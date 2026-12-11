import {
  AutoModerationActionType,
  AutoModerationRuleKeywordPresetType,
  AutoModerationRuleTriggerType,
  ChannelType,
  GuildDefaultMessageNotifications,
  GuildExplicitContentFilter,
  GuildMFALevel,
  GuildSystemChannelFlags,
  GuildVerificationLevel,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
  type AutoModerationRule,
  type Client,
  type Guild,
  type GuildBasedChannel,
  type NonThreadGuildBasedChannel,
  type PermissionResolvable,
  type Role,
} from "discord.js";
import type { ServerActionsHost } from "../../../core/contracts.ts";
import "../../../core/tools/hosts.ts";
import type {
  AutomodActionInfo,
  PendingApprovalInfo,
  ServerAutomodRuleDetail,
  ServerBotPermissions,
  ServerChannelConfig,
  ServerChannelPermissions,
  ServerChannelTreeEntry,
  ServerMemberPermissions,
  ServerRoleDetail,
  ServerRoleRef,
  ServerSettingsInfo,
} from "../../../core/tools/hosts.ts";
import { PERMISSION_FLAGS, type Op } from "../../../core/tools/serverActions/ops.ts";
import { addOpsToDraft, type AddOpsResult, type DraftTool } from "../../../core/tools/serverActions/schema.ts";
import { claimApproval, finishApproval, insertApproval, listPendingApprovals, newApprovalId, setApprovalMessageId } from "../../../db/pendingApprovals.ts";
import { getLogger } from "../../../logger.ts";
import { prepareBatch } from "../actions/batch.ts";
import { cardFits, renderCard, type ActionPayload } from "../actions/layout.ts";
import { APPROVAL_TTL_MS, type PreparedBatch, type StoredApproval } from "../actions/types.ts";

const log = getLogger("server-actions");

type Orm = Parameters<typeof insertApproval>[1];

export interface ApprovalThread {
  id: string;
  send(p: ActionPayload): Promise<{ id: string; delete?(): Promise<unknown> }>;
}

export interface ServerActionsHostDeps {
  prepareBatch?: typeof prepareBatch;
  orm?: Orm;
  now?: () => number;
}

const TEXT_GROUP = new Set<ChannelType>([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia]);
const VOICE_GROUP = new Set<ChannelType>([ChannelType.GuildVoice, ChannelType.GuildStageVoice]);

const VERIFICATION: Record<GuildVerificationLevel, string> = {
  [GuildVerificationLevel.None]: "none",
  [GuildVerificationLevel.Low]: "low",
  [GuildVerificationLevel.Medium]: "medium",
  [GuildVerificationLevel.High]: "high",
  [GuildVerificationLevel.VeryHigh]: "very_high",
};
const CONTENT_FILTER: Record<GuildExplicitContentFilter, string> = {
  [GuildExplicitContentFilter.Disabled]: "disabled",
  [GuildExplicitContentFilter.MembersWithoutRoles]: "members_without_roles",
  [GuildExplicitContentFilter.AllMembers]: "all_members",
};
const NOTIFICATIONS: Record<GuildDefaultMessageNotifications, string> = {
  [GuildDefaultMessageNotifications.AllMessages]: "all_messages",
  [GuildDefaultMessageNotifications.OnlyMentions]: "only_mentions",
};
const SUPPRESS: [string, GuildSystemChannelFlags][] = [
  ["join", GuildSystemChannelFlags.SuppressJoinNotifications],
  ["boost", GuildSystemChannelFlags.SuppressPremiumSubscriptions],
  ["setup_tips", GuildSystemChannelFlags.SuppressGuildReminderNotifications],
  ["join_replies", GuildSystemChannelFlags.SuppressJoinNotificationReplies],
];
const TRIGGER: Partial<Record<AutoModerationRuleTriggerType, string>> = {
  [AutoModerationRuleTriggerType.Keyword]: "keyword",
  [AutoModerationRuleTriggerType.Spam]: "spam",
  [AutoModerationRuleTriggerType.KeywordPreset]: "keyword_preset",
  [AutoModerationRuleTriggerType.MentionSpam]: "mention_spam",
  [AutoModerationRuleTriggerType.MemberProfile]: "member_profile",
};
const PRESET: Record<AutoModerationRuleKeywordPresetType, string> = {
  [AutoModerationRuleKeywordPresetType.Profanity]: "profanity",
  [AutoModerationRuleKeywordPresetType.SexualContent]: "sexual_content",
  [AutoModerationRuleKeywordPresetType.Slurs]: "slurs",
};
const ACTION: Partial<Record<AutoModerationActionType, AutomodActionInfo["type"]>> = {
  [AutoModerationActionType.BlockMessage]: "block_message",
  [AutoModerationActionType.SendAlertMessage]: "send_alert_message",
  [AutoModerationActionType.Timeout]: "timeout",
  [AutoModerationActionType.BlockMemberInteraction]: "block_member_interaction",
};

function channelTypeName(type: ChannelType): string {
  switch (type) {
    case ChannelType.GuildText: return "text";
    case ChannelType.GuildVoice: return "voice";
    case ChannelType.GuildCategory: return "category";
    case ChannelType.GuildAnnouncement: return "announcement";
    case ChannelType.GuildForum: return "forum";
    case ChannelType.GuildMedia: return "media";
    case ChannelType.GuildStageVoice: return "stage";
    default: return "other";
  }
}

const DRAFTABLE_FLAGS = new Set<string>(PERMISSION_FLAGS);

// toArray also yields deprecated aliases (ManageEmojisAndStickers) that the draft tools reject.
function permissionNames(bits: PermissionResolvable): string[] {
  return new PermissionsBitField(bits).toArray().filter((f) => DRAFTABLE_FLAGS.has(f));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function bySnowflake(a: { id: string }, b: { id: string }): number {
  const x = BigInt(a.id);
  const y = BigInt(b.id);
  return x < y ? -1 : x > y ? 1 : 0;
}

function roleRef(role: Role): ServerRoleRef {
  return { id: role.id, name: role.name, position: role.position };
}

type SidebarChannel = NonThreadGuildBasedChannel;

function isSidebarChannel(ch: GuildBasedChannel | null | undefined): ch is SidebarChannel {
  return !!ch && !ch.isThread();
}

function isPrivate(ch: SidebarChannel, guild: Guild): boolean {
  const perms = ch.permissionsFor(guild.roles.everyone);
  return perms ? !perms.has(PermissionFlagsBits.ViewChannel) : false;
}

/** Discord's sidebar order: uncategorised channels first, then each category with its children;
 *  within a group text-like channels come before voice, each by position then id. */
export function sidebarOrder<C extends { id: string; type: ChannelType; parentId: string | null; rawPosition: number }>(channels: C[]): C[] {
  const groupRank = (c: C) => (VOICE_GROUP.has(c.type) ? 1 : 0);
  const sort = (list: C[]) => list.sort((a, b) => groupRank(a) - groupRank(b) || a.rawPosition - b.rawPosition || bySnowflake(a, b));
  const categories = sort(channels.filter((c) => c.type === ChannelType.GuildCategory));
  const categoryIds = new Set(categories.map((c) => c.id));
  const children = (parent: string | null) =>
    sort(channels.filter((c) => c.type !== ChannelType.GuildCategory && (parent === null ? !c.parentId || !categoryIds.has(c.parentId) : c.parentId === parent)));
  return [...children(null), ...categories.flatMap((cat) => [cat, ...children(cat.id)])];
}

export class DiscordServerActionsHost implements ServerActionsHost {
  private draft: Op[] = [];
  private submitting = false;
  private readonly prepare: typeof prepareBatch;
  private readonly orm: Orm | undefined;
  private readonly now: () => number;

  constructor(
    private readonly client: Client<true>,
    private readonly guildId: string,
    private readonly thread: ApprovalThread,
    private readonly requester: { id: string; username: string },
    deps: ServerActionsHostDeps = {},
  ) {
    this.prepare = deps.prepareBatch ?? prepareBatch;
    this.orm = deps.orm;
    this.now = deps.now ?? Date.now;
  }

  addOps(tool: DraftTool, ops: unknown[]): AddOpsResult {
    return addOpsToDraft(this.draft, tool, ops, {
      guildId: this.guildId,
      parentOf: (channelId) => {
        const ch = this.client.guilds.cache.get(this.guildId)?.channels.cache.get(channelId);
        if (!ch) return undefined;
        return "parentId" in ch ? ch.parentId : null;
      },
    });
  }

  discardDraft(): number {
    const n = this.draft.length;
    this.draft = [];
    return n;
  }

  /** Discards a draft left at turn end; never posted automatically. */
  dropUnsubmitted(): number {
    const n = this.draft.length;
    if (n > 0) {
      log.info({ guildId: this.guildId, threadId: this.thread.id, requesterId: this.requester.id, ops: n, kinds: this.draft.map((o) => o.kind) }, "discarding unsubmitted server-actions draft");
    }
    this.draft = [];
    return n;
  }

  async submit(args: { ownerTainted: boolean }): Promise<{ approvalId: string; lines: string[] } | { errors: string[] }> {
    if (this.draft.length === 0) return { errors: ["The draft is empty: add ops with the draft_* tools first."] };
    if (this.submitting) return { errors: ["A submit is already in progress for this turn."] };
    this.submitting = true;
    const ops = [...this.draft];
    try {
      const guild = await this.client.guilds.fetch(this.guildId);
      const prepared = await this.prepare(guild, ops);
      if (!prepared.ok) return { errors: prepared.errors };

      const now = this.now();
      const approval: StoredApproval = {
        id: newApprovalId(),
        guildId: this.guildId,
        threadId: this.thread.id,
        messageId: null,
        requesterId: this.requester.id,
        requesterTainted: args.ownerTainted,
        batch: prepared.batch,
        status: "pending",
        results: null,
        decidedBy: null,
        createdAt: now,
        expiresAt: now + APPROVAL_TTL_MS,
        decidedAt: null,
      };
      if (!cardFits(approval)) {
        return { errors: [`These ${ops.length} changes don't all fit on one approval card. Split them into smaller batches (discard_draft, then draft and submit each part separately).`] };
      }
      insertApproval(approval, this.orm);
      let message: { id: string; delete?(): Promise<unknown> };
      try {
        message = await this.thread.send(renderCard(approval));
      } catch (err) {
        // A pending row without a card could never be clicked; take it out of the pending list.
        if (claimApproval(approval.id, "system", this.now(), this.orm)) finishApproval(approval.id, "failed", [], this.now(), this.orm);
        log.warn({ err, approvalId: approval.id, guildId: this.guildId }, "failed to post server-actions approval card");
        return { errors: [`Could not post the approval card: ${errorText(err)}. The draft is kept; try submit_changes again.`] };
      }
      try {
        setApprovalMessageId(approval.id, message.id, this.orm);
      } catch (err) {
        // Clicks are matched against the stored message id, so an unrecorded card could never be approved.
        if (claimApproval(approval.id, "system", this.now(), this.orm)) finishApproval(approval.id, "failed", [], this.now(), this.orm);
        await message.delete?.().catch(() => {});
        log.warn({ err, approvalId: approval.id, guildId: this.guildId }, "failed to record server-actions approval message");
        return { errors: [`Could not record the approval card: ${errorText(err)}. The draft is kept; try submit_changes again.`] };
      }
      // Only the submitted ops: parallel draft or discard calls may have changed the draft while this awaited.
      this.draft = this.draft.filter((o) => !ops.includes(o));
      log.info({ approvalId: approval.id, guildId: this.guildId, threadId: this.thread.id, ops: ops.length }, "server-actions approval posted");
      return { approvalId: approval.id, lines: summaryLines(prepared.batch) };
    } catch (err) {
      return { errors: [`Could not prepare the changes: ${errorText(err)}`] };
    } finally {
      this.submitting = false;
    }
  }

  async listPending(): Promise<PendingApprovalInfo[]> {
    return listPendingApprovals(this.guildId, this.now(), this.orm).map((a) => ({
      id: a.id,
      requesterId: a.requesterId,
      lines: a.batch.ops.map((p) => p.summary),
      expiresAt: a.expiresAt,
    }));
  }

  // ── Reads ─────────────────────────────────────────────────────────────────

  private async guild(): Promise<Guild> {
    return this.client.guilds.fetch(this.guildId);
  }

  private async channel(guild: Guild, channelId: string): Promise<SidebarChannel | string> {
    let ch: GuildBasedChannel | null;
    try {
      ch = await guild.channels.fetch(channelId, { force: true });
    } catch {
      return `Unknown channel ${channelId}`;
    }
    if (!isSidebarChannel(ch)) return `Channel ${channelId} is not a server channel (threads aren't supported)`;
    return ch;
  }

  async getChannelConfig(channelId: string): Promise<ServerChannelConfig | { error: string }> {
    try {
      const guild = await this.guild();
      const ch = await this.channel(guild, channelId);
      if (typeof ch === "string") return { error: ch };
      const parent = ch.parentId ? guild.channels.cache.get(ch.parentId) : undefined;
      const info: ServerChannelConfig = {
        id: ch.id,
        name: ch.name,
        type: channelTypeName(ch.type),
        parentId: ch.parentId,
        position: ch.position,
        isPrivate: isPrivate(ch, guild),
        permissionsLocked: ch.permissionsLocked,
        overwriteCount: ch.permissionOverwrites.cache.size,
      };
      if (parent) info.parentName = parent.name;
      const c = ch as unknown as Record<string, unknown>;
      if ("topic" in c) info.topic = (c.topic as string | null) ?? null;
      if (typeof c.rateLimitPerUser === "number") info.slowmodeSeconds = c.rateLimitPerUser;
      if (typeof c.nsfw === "boolean") info.nsfw = c.nsfw;
      if (typeof c.bitrate === "number") info.bitrate = c.bitrate;
      if (typeof c.userLimit === "number") info.userLimit = c.userLimit;
      if ("defaultAutoArchiveDuration" in c) info.defaultAutoArchiveMinutes = (c.defaultAutoArchiveDuration as number | null | undefined) ?? null;
      if ("defaultThreadRateLimitPerUser" in c) info.defaultThreadSlowmodeSeconds = (c.defaultThreadRateLimitPerUser as number | null | undefined) ?? null;
      if (Array.isArray(c.availableTags)) {
        info.forumTags = (c.availableTags as { id: string; name: string; moderated: boolean; emoji: { id: string | null; name: string | null } | null }[]).map((t) => {
          const tag: { id: string; name: string; emoji?: string; moderated: boolean } = { id: t.id, name: t.name, moderated: t.moderated };
          const emoji = t.emoji?.name ?? t.emoji?.id;
          if (emoji) tag.emoji = emoji;
          return tag;
        });
      }
      return info;
    } catch (err) {
      return { error: `Failed to fetch channel config: ${errorText(err)}` };
    }
  }

  async getChannelTree(): Promise<ServerChannelTreeEntry[] | { error: string }> {
    try {
      const guild = await this.guild();
      const fetched = await guild.channels.fetch();
      const channels = [...fetched.values()].filter(isSidebarChannel);
      return sidebarOrder(channels).map((ch) => ({
        id: ch.id,
        name: ch.name,
        type: channelTypeName(ch.type),
        parentId: ch.parentId,
        position: ch.position,
        isPrivate: isPrivate(ch, guild),
        synced: ch.type === ChannelType.GuildCategory ? null : ch.permissionsLocked,
      }));
    } catch (err) {
      return { error: `Failed to fetch channels: ${errorText(err)}` };
    }
  }

  async getRoleDetails(roleId?: string): Promise<ServerRoleDetail[] | { error: string }> {
    try {
      const guild = await this.guild();
      const roles = await guild.roles.fetch();
      const selected = roleId ? [roles.get(roleId)].filter((r): r is Role => !!r) : [...roles.values()];
      if (roleId && selected.length === 0) return { error: `Unknown role ${roleId}` };
      return selected
        .sort((a, b) => b.position - a.position || bySnowflake(a, b))
        .map((r) => ({
          id: r.id,
          name: r.name,
          position: r.position,
          isEveryone: r.id === guild.id,
          colors: { primary: r.colors.primaryColor, secondary: r.colors.secondaryColor, tertiary: r.colors.tertiaryColor },
          hoist: r.hoist,
          mentionable: r.mentionable,
          managed: r.managed,
          unicodeEmoji: r.unicodeEmoji,
          permissions: permissionNames(r.permissions),
        }));
    } catch (err) {
      return { error: `Failed to fetch roles: ${errorText(err)}` };
    }
  }

  async getChannelPermissions(channelId: string): Promise<ServerChannelPermissions | { error: string }> {
    try {
      const guild = await this.guild();
      await guild.roles.fetch();
      const ch = await this.channel(guild, channelId);
      if (typeof ch === "string") return { error: ch };
      const overwrites = [...ch.permissionOverwrites.cache.values()].map((o) => {
        const isRole = o.type === OverwriteType.Role;
        const info: ServerChannelPermissions["overwrites"][number] = {
          type: isRole ? "role" : "member",
          id: o.id,
          allow: permissionNames(o.allow),
          deny: permissionNames(o.deny),
        };
        const name = isRole ? (o.id === guild.id ? "@everyone" : guild.roles.cache.get(o.id)?.name) : guild.members.cache.get(o.id)?.user.username;
        if (name) info.name = name;
        return info;
      });
      return {
        channelId: ch.id,
        channelName: ch.name,
        parentId: ch.parentId,
        permissionsLocked: ch.permissionsLocked,
        overwrites,
        everyoneEffective: permissionNames(ch.permissionsFor(guild.roles.everyone) ?? 0n),
      };
    } catch (err) {
      return { error: `Failed to fetch channel permissions: ${errorText(err)}` };
    }
  }

  async getMemberPermissions(args: { userId: string; channelId?: string }): Promise<ServerMemberPermissions | { error: string }> {
    try {
      const guild = await this.guild();
      await guild.roles.fetch();
      let member;
      try {
        member = await guild.members.fetch({ user: args.userId, force: true });
      } catch {
        return { error: `User ${args.userId} is not a member of this server` };
      }
      let permissions: string[];
      let scope = "guild";
      if (args.channelId) {
        const ch = await this.channel(guild, args.channelId);
        if (typeof ch === "string") return { error: ch };
        permissions = permissionNames(member.permissionsIn(ch));
        scope = ch.id;
      } else {
        permissions = permissionNames(member.permissions);
      }
      return {
        userId: member.id,
        username: member.user.username,
        scope,
        permissions,
        isOwner: guild.ownerId === member.id,
        isAdmin: member.permissions.has(PermissionFlagsBits.Administrator),
        highestRole: roleRef(member.roles.highest),
        timedOutUntil: member.communicationDisabledUntilTimestamp,
      };
    } catch (err) {
      return { error: `Failed to fetch member permissions: ${errorText(err)}` };
    }
  }

  async getServerSettings(): Promise<ServerSettingsInfo | { error: string }> {
    try {
      const guild = await this.client.guilds.fetch({ guild: this.guildId, force: true });
      return {
        verificationLevel: VERIFICATION[guild.verificationLevel] ?? String(guild.verificationLevel),
        explicitContentFilter: CONTENT_FILTER[guild.explicitContentFilter] ?? String(guild.explicitContentFilter),
        defaultNotifications: NOTIFICATIONS[guild.defaultMessageNotifications] ?? String(guild.defaultMessageNotifications),
        systemChannelId: guild.systemChannelId,
        systemChannelSuppress: SUPPRESS.filter(([, flag]) => guild.systemChannelFlags.has(flag)).map(([name]) => name),
        rulesChannelId: guild.rulesChannelId,
        publicUpdatesChannelId: guild.publicUpdatesChannelId,
        safetyAlertsChannelId: guild.safetyAlertsChannelId,
        afkChannelId: guild.afkChannelId,
        afkTimeoutSeconds: guild.afkTimeout,
        mfaLevel: guild.mfaLevel === GuildMFALevel.Elevated ? "elevated" : "none",
        features: [...guild.features],
      };
    } catch (err) {
      return { error: `Failed to fetch server settings: ${errorText(err)}` };
    }
  }

  async getAutomodRules(ruleId?: string): Promise<ServerAutomodRuleDetail[] | { error: string }> {
    try {
      const guild = await this.guild();
      let rules: AutoModerationRule[];
      if (ruleId) {
        try {
          rules = [await guild.autoModerationRules.fetch({ autoModerationRule: ruleId, force: true })];
        } catch {
          return { error: `Unknown automod rule ${ruleId}` };
        }
      } else {
        rules = [...(await guild.autoModerationRules.fetch()).values()];
      }
      return rules.map(automodDetail);
    } catch (err) {
      return { error: `Failed to fetch automod rules: ${errorText(err)}` };
    }
  }

  async getBotPermissions(): Promise<ServerBotPermissions | { error: string }> {
    try {
      const guild = await this.guild();
      await guild.roles.fetch();
      const me = await guild.members.fetchMe({ force: true });
      return {
        userId: me.id,
        permissions: permissionNames(me.permissions),
        isAdmin: me.permissions.has(PermissionFlagsBits.Administrator),
        highestRole: roleRef(me.roles.highest),
      };
    } catch (err) {
      return { error: `Failed to fetch the bot's permissions: ${errorText(err)}` };
    }
  }
}

function automodDetail(rule: AutoModerationRule): ServerAutomodRuleDetail {
  const meta = rule.triggerMetadata;
  return {
    id: rule.id,
    name: rule.name,
    trigger: TRIGGER[rule.triggerType] ?? `unknown (${rule.triggerType})`,
    enabled: rule.enabled,
    creatorId: rule.creatorId,
    keywords: [...(meta.keywordFilter ?? [])],
    regex: [...(meta.regexPatterns ?? [])],
    allow: [...(meta.allowList ?? [])],
    presets: (meta.presets ?? []).map((p) => PRESET[p] ?? String(p)),
    mentionLimit: meta.mentionTotalLimit ?? null,
    mentionRaidProtection: meta.mentionRaidProtectionEnabled ?? null,
    actions: [...rule.actions.values()].map((a) => {
      const info: AutomodActionInfo = { type: ACTION[a.type] ?? "unknown" };
      if (a.metadata.channelId) info.channelId = a.metadata.channelId;
      if (a.metadata.durationSeconds != null) info.durationSeconds = a.metadata.durationSeconds;
      if (a.metadata.customMessage != null) info.customMessage = a.metadata.customMessage;
      return info;
    }),
    exemptRoleIds: [...rule.exemptRoles.keys()],
    exemptChannelIds: [...rule.exemptChannels.keys()],
  };
}

function summaryLines(batch: PreparedBatch): string[] {
  return [...batch.ops.map((p) => p.summary), ...[...new Set(batch.warnings.map((w) => w.text))].map((w) => `Warning: ${w}`)];
}
