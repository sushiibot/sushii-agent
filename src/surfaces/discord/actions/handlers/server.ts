import {
  ChannelType,
  GuildDefaultMessageNotifications,
  GuildExplicitContentFilter,
  GuildSystemChannelFlags,
  GuildVerificationLevel,
  PermissionFlagsBits,
  type Guild,
  type GuildEditOptions,
} from "discord.js";
import { REF_PREFIX, isRef, type EntityRef, type ServerEditOp } from "../../../../core/tools/serverActions/ops.ts";
import { DriftError, type ApplyOutcome, type DetailBlock, type OpHandler, type PrepareContext, type PreparedOp, type Warning } from "../types.ts";

type Verification = NonNullable<ServerEditOp["verificationLevel"]>;
type ContentFilter = NonNullable<ServerEditOp["explicitContentFilter"]>;
type Notifications = NonNullable<ServerEditOp["defaultNotifications"]>;
type Suppress = NonNullable<ServerEditOp["systemChannelSuppress"]>[number];

const VERIFICATION: Record<Verification, GuildVerificationLevel> = {
  none: GuildVerificationLevel.None,
  low: GuildVerificationLevel.Low,
  medium: GuildVerificationLevel.Medium,
  high: GuildVerificationLevel.High,
  very_high: GuildVerificationLevel.VeryHigh,
};

const VERIFICATION_LABEL: Record<Verification, string> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  very_high: "Highest",
};

const VERIFICATION_EXPLAIN: Record<Verification, string> = {
  none: "unrestricted",
  low: "must have a verified email",
  medium: "account older than 5 minutes",
  high: "member of the server for longer than 10 minutes",
  very_high: "must have a verified phone number",
};

const CONTENT_FILTER: Record<ContentFilter, GuildExplicitContentFilter> = {
  disabled: GuildExplicitContentFilter.Disabled,
  members_without_roles: GuildExplicitContentFilter.MembersWithoutRoles,
  all_members: GuildExplicitContentFilter.AllMembers,
};

const CONTENT_FILTER_LABEL: Record<ContentFilter, string> = {
  disabled: "off",
  members_without_roles: "members without roles",
  all_members: "all members",
};

const NOTIFICATIONS: Record<Notifications, GuildDefaultMessageNotifications> = {
  all_messages: GuildDefaultMessageNotifications.AllMessages,
  only_mentions: GuildDefaultMessageNotifications.OnlyMentions,
};

const NOTIFICATIONS_LABEL: Record<Notifications, string> = {
  all_messages: "all messages",
  only_mentions: "only @mentions",
};

const SUPPRESS_FLAG: Record<Suppress, GuildSystemChannelFlags> = {
  join: GuildSystemChannelFlags.SuppressJoinNotifications,
  boost: GuildSystemChannelFlags.SuppressPremiumSubscriptions,
  setup_tips: GuildSystemChannelFlags.SuppressGuildReminderNotifications,
  join_replies: GuildSystemChannelFlags.SuppressJoinNotificationReplies,
};

/** The system-channel flag bits this op manages; any others keep their live value. */
const SUPPRESS_MASK = Object.values(SUPPRESS_FLAG).reduce((a, b) => a | b, 0);

export const AFK_TIMEOUTS = [60, 300, 900, 1800, 3600] as const;

const CHANNEL_FIELDS = ["systemChannel", "rulesChannel", "publicUpdatesChannel", "safetyAlertsChannel", "afkChannel"] as const;
type ChannelField = (typeof CHANNEL_FIELDS)[number];
const COMMUNITY_CHANNELS: readonly ChannelField[] = ["rulesChannel", "publicUpdatesChannel", "safetyAlertsChannel"];

const FIELD_LABEL: Record<keyof Omit<ServerEditOp, "kind">, string> = {
  verificationLevel: "Verification",
  explicitContentFilter: "Content filter",
  defaultNotifications: "Default notifications",
  systemChannel: "System channel",
  systemChannelSuppress: "System messages suppressed",
  rulesChannel: "Rules channel",
  publicUpdatesChannel: "Community updates channel",
  safetyAlertsChannel: "Safety alerts channel",
  afkChannel: "AFK channel",
  afkTimeoutSeconds: "AFK timeout",
};

type Field = keyof typeof FIELD_LABEL;
type Snapshot = Partial<Record<Field, number | string | null>>;

function liveValue(guild: Guild, field: Field): number | string | null {
  switch (field) {
    case "verificationLevel":
      return guild.verificationLevel;
    case "explicitContentFilter":
      return guild.explicitContentFilter;
    case "defaultNotifications":
      return guild.defaultMessageNotifications;
    case "systemChannel":
      return guild.systemChannelId;
    case "systemChannelSuppress":
      return guild.systemChannelFlags.bitfield & SUPPRESS_MASK;
    case "rulesChannel":
      return guild.rulesChannelId;
    case "publicUpdatesChannel":
      return guild.publicUpdatesChannelId;
    case "safetyAlertsChannel":
      return guild.safetyAlertsChannelId;
    case "afkChannel":
      return guild.afkChannelId;
    case "afkTimeoutSeconds":
      return guild.afkTimeout;
  }
}

function touchedFields(op: ServerEditOp): Field[] {
  return (Object.keys(FIELD_LABEL) as Field[]).filter((f) => op[f] !== undefined);
}

function keyOf<T extends string>(map: Record<T, number>, value: number | string | null): T | undefined {
  return (Object.keys(map) as T[]).find((k) => map[k] === value);
}

function suppressNames(bits: number): Suppress[] {
  return (Object.keys(SUPPRESS_FLAG) as Suppress[]).filter((k) => (bits & SUPPRESS_FLAG[k]) !== 0);
}

function suppressBits(list: readonly Suppress[]): number {
  return list.reduce((acc, k) => acc | SUPPRESS_FLAG[k], 0);
}

function formatSeconds(s: number): string {
  return s >= 3600 ? `${s / 3600}h` : `${s / 60}m`;
}

function isCommunity(guild: Guild): boolean {
  return guild.features.includes("COMMUNITY");
}

function channelError(ctx: PrepareContext, field: ChannelField, ref: EntityRef): string | null {
  const what = FIELD_LABEL[field];
  if (isRef(ref)) {
    const info = ctx.refs.get(ref.slice(REF_PREFIX.length));
    if (!info || info.entity !== "channel") return `${what}: ${ref} is not a channel created earlier in this batch`;
    if (info.isCategory) return `${what}: ${ref} is a category`;
    return null;
  }
  const channel = ctx.guild.channels.cache.get(ref);
  if (!channel) return `${what}: channel ${ref} not found`;
  if (field === "afkChannel") {
    if (channel.type !== ChannelType.GuildVoice) return `${what}: <#${ref}> must be a voice channel`;
  } else if (channel.type !== ChannelType.GuildText) {
    return `${what}: <#${ref}> must be a text channel`;
  }
  return null;
}

function communityError(guild: Guild, op: ServerEditOp): string | null {
  const community = isCommunity(guild);
  if (!community) {
    const field = COMMUNITY_CHANNELS.find((f) => op[f] !== undefined && op[f] !== null);
    if (field) return `${FIELD_LABEL[field]} requires a Community server`;
    return null;
  }
  const cleared = (["rulesChannel", "publicUpdatesChannel"] as const).find((f) => op[f] === null);
  if (cleared) return `Community servers must keep a ${FIELD_LABEL[cleared].toLowerCase()}`;
  if (op.explicitContentFilter !== undefined && op.explicitContentFilter !== "all_members") {
    return "Community servers must keep the explicit content filter on all members";
  }
  if (op.verificationLevel === "none") return "Community servers need a verification level of at least low";
  return null;
}

function describe(ctx: PrepareContext, field: Field, value: number | string | null | readonly Suppress[]): string {
  switch (field) {
    case "verificationLevel": {
      const k = typeof value === "string" ? (value as Verification) : keyOf(VERIFICATION, value as number);
      return k ? VERIFICATION_LABEL[k] : String(value);
    }
    case "explicitContentFilter": {
      const k = typeof value === "string" ? (value as ContentFilter) : keyOf(CONTENT_FILTER, value as number);
      return k ? CONTENT_FILTER_LABEL[k] : String(value);
    }
    case "defaultNotifications": {
      const k = typeof value === "string" ? (value as Notifications) : keyOf(NOTIFICATIONS, value as number);
      return k ? NOTIFICATIONS_LABEL[k] : String(value);
    }
    case "systemChannelSuppress": {
      const names = Array.isArray(value) ? (value as Suppress[]) : suppressNames(value as number);
      return names.length ? names.map((n) => n.replace(/_/g, " ")).join(", ") : "none";
    }
    case "afkTimeoutSeconds":
      return formatSeconds(value as number);
    default:
      return value === null ? "none" : ctx.label(value as string, "channel");
  }
}

const editHandler: OpHandler<"server.edit"> = {
  kinds: ["server.edit"],

  async prepare(ctx, op, index) {
    const fields = touchedFields(op);
    if (fields.length === 0) return { error: "server.edit needs at least one setting to change" };
    if (op.afkTimeoutSeconds !== undefined && !(AFK_TIMEOUTS as readonly number[]).includes(op.afkTimeoutSeconds)) {
      return { error: `afkTimeoutSeconds must be one of ${AFK_TIMEOUTS.join(", ")}` };
    }
    if (op.verificationLevel !== undefined && !(op.verificationLevel in VERIFICATION)) return { error: `unknown verification level ${op.verificationLevel}` };
    if (op.explicitContentFilter !== undefined && !(op.explicitContentFilter in CONTENT_FILTER)) return { error: `unknown content filter ${op.explicitContentFilter}` };
    if (op.defaultNotifications !== undefined && !(op.defaultNotifications in NOTIFICATIONS)) return { error: `unknown notification setting ${op.defaultNotifications}` };
    if (op.systemChannelSuppress?.some((s) => !(s in SUPPRESS_FLAG))) return { error: `systemChannelSuppress accepts ${Object.keys(SUPPRESS_FLAG).join(", ")}` };
    for (const f of CHANNEL_FIELDS) {
      const v = op[f];
      if (v === undefined || v === null) continue;
      const err = channelError(ctx, f, v);
      if (err) return { error: err };
    }
    const communityErr = communityError(ctx.guild, op);
    if (communityErr) return { error: communityErr };
    if (!ctx.me.permissions.has(PermissionFlagsBits.ManageGuild)) return { error: "I'm missing ManageGuild needed to change server settings" };

    const snapshot: Snapshot = {};
    const parts: string[] = [];
    const lines: string[] = [];
    for (const f of fields) {
      const before = liveValue(ctx.guild, f);
      snapshot[f] = before;
      const after = op[f] as number | string | null | readonly Suppress[];
      const oldText = describe(ctx, f, before);
      const newText = describe(ctx, f, after);
      parts.push(`**${FIELD_LABEL[f]}** ${oldText} → ${newText}`);
      let line = `${FIELD_LABEL[f]}: ${oldText} → ${newText}`;
      if (f === "verificationLevel") line += ` (${VERIFICATION_LABEL[op.verificationLevel!]}: ${VERIFICATION_EXPLAIN[op.verificationLevel!]})`;
      lines.push(line);
    }

    const unchanged = fields.every((f) => {
      const before = snapshot[f];
      if (f === "systemChannelSuppress") return before === suppressBits(op.systemChannelSuppress ?? []);
      if (f === "verificationLevel") return before === VERIFICATION[op.verificationLevel!];
      if (f === "explicitContentFilter") return before === CONTENT_FILTER[op.explicitContentFilter!];
      if (f === "defaultNotifications") return before === NOTIFICATIONS[op.defaultNotifications!];
      return before === op[f];
    });
    const warnings: Warning[] = unchanged ? [{ kind: "no_effect", text: "These server settings already have the requested values" }] : [];
    const detail: DetailBlock[] = [{ kind: "text", text: lines.join("\n") }];

    return {
      index,
      op,
      summary: parts.join(" · "),
      detail,
      required: [{ scope: { kind: "guild" }, permissions: ["ManageGuild"] }],
      toggled: [],
      warnings,
      snapshot,
    } satisfies Omit<PreparedOp, "dependsOn">;
  },

  async apply(ctx, prepared): Promise<ApplyOutcome> {
    const op = prepared.op as ServerEditOp;
    const snapshot = prepared.snapshot as Snapshot;
    if (!ctx.me.permissions.has(PermissionFlagsBits.ManageGuild)) throw new Error("bot is missing ManageGuild");
    const guild = await ctx.guild.fetch();
    for (const f of Object.keys(snapshot) as Field[]) {
      if (liveValue(guild, f) !== snapshot[f]) throw new DriftError(`${FIELD_LABEL[f]} changed since this was proposed`);
    }
    const communityErr = communityError(guild, op);
    if (communityErr) throw new DriftError(communityErr);

    const resolveChannel = (v: EntityRef | null | undefined) => (v === undefined || v === null ? v : ctx.resolve(v));
    const edit: GuildEditOptions = { reason: ctx.reason };
    if (op.verificationLevel !== undefined) edit.verificationLevel = VERIFICATION[op.verificationLevel];
    if (op.explicitContentFilter !== undefined) edit.explicitContentFilter = CONTENT_FILTER[op.explicitContentFilter];
    if (op.defaultNotifications !== undefined) edit.defaultMessageNotifications = NOTIFICATIONS[op.defaultNotifications];
    if (op.systemChannel !== undefined) edit.systemChannel = resolveChannel(op.systemChannel);
    if (op.rulesChannel !== undefined) edit.rulesChannel = resolveChannel(op.rulesChannel);
    if (op.publicUpdatesChannel !== undefined) edit.publicUpdatesChannel = resolveChannel(op.publicUpdatesChannel);
    if (op.safetyAlertsChannel !== undefined) edit.safetyAlertsChannel = resolveChannel(op.safetyAlertsChannel);
    if (op.afkChannel !== undefined) edit.afkChannel = resolveChannel(op.afkChannel);
    if (op.afkTimeoutSeconds !== undefined) edit.afkTimeout = op.afkTimeoutSeconds;
    if (op.systemChannelSuppress !== undefined) {
      edit.systemChannelFlags = (guild.systemChannelFlags.bitfield & ~SUPPRESS_MASK) | suppressBits(op.systemChannelSuppress);
    }
    await guild.edit(edit);
    return {};
  },
};

export const serverHandlers: OpHandler[] = [editHandler] as OpHandler[];
