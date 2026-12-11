// Server-configuration tools: reads, a per-turn draft of ops, and one submit that posts an
// approval card. Nothing here applies a change; a person approves the card in Discord.
import type { ToolContext, ToolEntry, ToolHosts } from "../../contracts.ts";
import type { AutomodActionInfo, ServerOverwriteInfo } from "../hosts.ts";
import "../hosts.ts";
import { OP_KINDS_BY_TOOL, PERMISSION_FLAGS } from "./ops.ts";
import type { DraftTool } from "./schema.ts";

type Ctx = ToolContext & Required<Pick<ToolHosts, "serverActions">>;

const SCOPE =
  "Server configuration only (channels, permission overwrites, roles, AutoMod rules, server settings). It never deletes channels, roles or rules and never acts on members or messages.";
const WORKFLOW =
  "Read the current state first, add the whole plan to the draft (any number of draft_* calls), then call submit_changes once. Nothing is posted or applied until submit_changes, and even then a person must approve the card.";
const REFS =
  'Create ops take an optional `ref` (1-64 letters, digits, "_" or "-"); later ops in the same draft reference the new entity as "$ref:<ref>". Other ID fields take a Discord ID (digits only).';

const id = (description: string) => ({ type: "string", description });
const idOrNone = (description: string) => ({ type: "string", description: `${description} "none" unsets it.` });
const str = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const bool = (description: string) => ({ type: "boolean", description });
const strList = (description: string) => ({ type: "array", items: { type: "string" }, description });
const permList = (description: string) => ({ type: "array", items: { type: "string", enum: [...PERMISSION_FLAGS] }, description });

const FLAGS_SCHEMA = {
  type: "object",
  description: 'Permission flag → "allow" | "deny" | "inherit" (back to unset). Only the listed flags change.',
  properties: Object.fromEntries(PERMISSION_FLAGS.map((f) => [f, { type: "string", enum: ["allow", "deny", "inherit"] }])),
};
const TARGET_SCHEMA = {
  type: "object",
  description: 'Who the overwrite is for. A role id (the server id = @everyone), a "$ref:" to a role created earlier in the draft, or a member user id.',
  properties: { type: { type: "string", enum: ["role", "member"] }, id: { type: "string" } },
  required: ["type", "id"],
};
const ACTIONS_SCHEMA = {
  type: "array",
  description:
    'AutoMod actions. Each: {type:"block_message", customMessage?} | {type:"send_alert_message", channel} | {type:"timeout", durationSeconds} (keyword and mention_spam rules only) | {type:"block_member_interaction"} (member_profile rules).',
  items: {
    type: "object",
    properties: {
      type: { type: "string", enum: ["block_message", "send_alert_message", "timeout", "block_member_interaction"] },
      customMessage: str("block_message: text shown to the member (≤150 chars)."),
      channel: id("send_alert_message: channel to post alerts in."),
      durationSeconds: num("timeout: seconds (≤2419200)."),
    },
    required: ["type"],
  },
};

function opsParameters(tool: DraftTool, properties: Record<string, unknown>) {
  return {
    type: "object",
    properties: {
      ops: {
        type: "array",
        description: "Ops to append to the draft, in order. Set only the fields used by each op's kind.",
        items: {
          type: "object",
          properties: { kind: { type: "string", enum: [...OP_KINDS_BY_TOOL[tool]] }, ...properties },
          required: ["kind"],
        },
      },
    },
    required: ["ops"],
  };
}

function draftEntry(tool: DraftTool, description: string, properties: Record<string, unknown>): ToolEntry<"serverActions"> {
  return {
    name: tool,
    definition: { name: tool, description: `${description}\n\n${SCOPE} ${WORKFLOW} ${REFS}`, parameters: opsParameters(tool, properties) },
    requiresHosts: ["serverActions"],
    async execute(input, ctx) {
      // Must run before any await: parallel draft calls keep their call order only because addOps is synchronous.
      const result = ctx.serverActions.addOps(tool, input.ops as unknown[]);
      if ("error" in result) return { content: result.error };
      return {
        content: `Added ${result.added} op(s) to the draft (${result.total} total). Not posted and not applied yet: call submit_changes when the whole plan is drafted.`,
      };
    },
  };
}

export const draftChannelChangesEntry = draftEntry(
  "draft_channel_changes",
  [
    "Add channel changes to the draft.",
    'Kinds: channel.create {name, type: text|voice|category|announcement|forum|stage, ref?, parent?, topic?, slowmodeSeconds?, nsfw?, overwrites?: [{target, flags}]} (put a private channel\'s overwrites here so it is never briefly public);',
    "channel.edit {channel, name?, topic?, slowmodeSeconds?, nsfw?, bitrate?, userLimit?, defaultAutoArchiveMinutes?: 60|1440|4320|10080, defaultThreadSlowmodeSeconds?, type?: text|announcement};",
    "channel.forumTags {channel, add?: [{name, emoji?, moderated?}], rename?: [{tagId, name}]};",
    'channel.move {channel, parent? (category id, "none" = top level, omit = same category), after? (sibling id, "none" = first, omit = last), syncPermissions?};',
    "channel.sync {channel} (copy the category's overwrites); channel.clone {source, ref?, name?}.",
    "Edit/move/sync/clone/forumTags can't target a channel created in the same draft: put those settings in its channel.create op.",
    "One op per channel per kind: combine changes to the same channel into one op.",
    "Don't sync a channel (or move it with syncPermissions) in the same draft as an overwrite change on it or on its category; submit those as separate requests.",
  ].join(" "),
  {
    ref: str('Create/clone: name for "$ref:<ref>" (1-64 letters, digits, "_" or "-").'),
    channel: id("Target channel id."),
    source: id("clone: channel to copy."),
    name: str("Channel name (1-100 chars)."),
    type: { type: "string", enum: ["text", "voice", "category", "announcement", "forum", "stage"], description: "create: channel type; edit: only text ↔ announcement." },
    parent: idOrNone('Category id or "$ref:" to a new category. move: "none" = top level.'),
    after: str('move: place directly after this sibling; "none" = first in its group.'),
    syncPermissions: bool("move: replace the channel's overwrites with the destination category's."),
    topic: str("Topic (≤1024 chars; forum ≤4096)."),
    slowmodeSeconds: num("Slowmode seconds (0-21600)."),
    nsfw: bool("Age-restricted."),
    bitrate: num("Voice bitrate (8000-384000)."),
    userLimit: num("Voice user limit (0 = unlimited)."),
    defaultAutoArchiveMinutes: num("Default thread auto-archive minutes: 60, 1440, 4320 or 10080."),
    defaultThreadSlowmodeSeconds: num("Default slowmode for new threads (0-21600)."),
    overwrites: {
      type: "array",
      description: "create: initial permission overwrites.",
      items: { type: "object", properties: { target: TARGET_SCHEMA, flags: FLAGS_SCHEMA }, required: ["target", "flags"] },
    },
    add: {
      type: "array",
      description: "forumTags: tags to add (name ≤20 chars).",
      items: { type: "object", properties: { name: { type: "string" }, emoji: { type: "string" }, moderated: { type: "boolean" } }, required: ["name"] },
    },
    rename: {
      type: "array",
      description: "forumTags: tags to rename, by tag id from get_channel_config.",
      items: { type: "object", properties: { tagId: { type: "string" }, name: { type: "string" } }, required: ["tagId", "name"] },
    },
  },
);

export const draftPermissionChangesEntry = draftEntry(
  "draft_permission_changes",
  [
    "Add channel permission-overwrite changes to the draft.",
    "Kinds: overwrite.set {channel, target: {type: role|member, id}, flags: {FlagName: allow|deny|inherit}} (only the listed flags change);",
    "overwrite.clear {channel, target} (removes that overwrite entirely);",
    "channel.lock {channel, unlock?, allowRoles?} (preset: deny sending, threads and reactions for @everyone; unlock sets them back to inherit; allowRoles keep an explicit Send Messages allow).",
    "@everyone is the role whose id equals the server id.",
    "Can't target a channel created in the same draft: put its overwrites in the channel.create op.",
    "One op per channel + target: combine flag changes into one overwrite.set, and don't mix channel.lock with an @everyone overwrite op on the same channel.",
  ].join(" "),
  {
    channel: id("Channel id."),
    target: TARGET_SCHEMA,
    flags: FLAGS_SCHEMA,
    unlock: bool("lock: undo the lock preset."),
    allowRoles: strList("lock: role ids (or $ref:) that can still post."),
  },
);

export const draftRoleChangesEntry = draftEntry(
  "draft_role_changes",
  [
    "Add role changes to the draft.",
    "Kinds: role.create {name, ref?, colors?: {primary, secondary?, tertiary?} (integers 0-16777215), hoist?, mentionable?, permissions?: [FlagName], below? | above?} (default placement: just above @everyone);",
    'role.edit {role, name?, colors?, hoist?, mentionable?, unicodeEmoji? ("none" clears), permissionsAdd?, permissionsRemove?};',
    "role.move {role, below | above} (exactly one).",
    "role.edit and role.move can't target a role created in the same draft: put those settings in role.create.",
    "A draft with a role.move can't contain any other positioned role op (another role.move, or a role.create with above/below): submit each as a separate request.",
    "One op per role per kind.",
  ].join(" "),
  {
    ref: str('create: name for "$ref:<ref>" (1-64 letters, digits, "_" or "-").'),
    role: id("Target role id."),
    name: str("Role name (1-100 chars)."),
    colors: {
      type: "object",
      description: "Role colors as integers (0xRRGGBB). secondary/tertiary make a gradient; null removes them.",
      properties: { primary: { type: "number" }, secondary: { type: "number" }, tertiary: { type: "number" } },
      required: ["primary"],
    },
    hoist: bool("Show members separately in the member list."),
    mentionable: bool("Anyone can @mention the role."),
    unicodeEmoji: str('Role icon emoji; "none" clears it.'),
    permissions: permList("create: the role's permissions."),
    permissionsAdd: permList("edit: permissions to grant."),
    permissionsRemove: permList("edit: permissions to revoke."),
    below: id("Place directly below this role."),
    above: id("Place directly above this role."),
  },
);

export const draftAutomodChangesEntry = draftEntry(
  "draft_automod_changes",
  [
    "Add AutoMod rule changes to the draft.",
    "Kinds: automod.create {name, trigger: keyword|spam|keyword_preset|mention_spam|member_profile, actions, ref?, keywords?, regex?, allow?, presets?: [profanity|sexual_content|slurs], mentionLimit?, exemptRoles?, exemptChannels?, enabled?};",
    "automod.edit {rule, name?, enabled?, keywordsAdd?, keywordsRemove?, regexAdd?, regexRemove?, allowAdd?, allowRemove?, actions? (replaces the list), exemptRolesAdd?, exemptRolesRemove?, exemptChannelsAdd?, exemptChannelsRemove?}.",
    "Timeout actions only work on keyword and mention_spam rules.",
    "automod.edit can't target a rule created in the same draft: put those settings in automod.create. One automod.edit per rule.",
    "Keywords ≤60 chars each, regex ≤260 chars (max 10). Rules can be disabled but never deleted.",
  ].join(" "),
  {
    ref: str('create: name for "$ref:<ref>" (1-64 letters, digits, "_" or "-").'),
    rule: id("Target rule id (from list_automod_rules)."),
    name: str("Rule name (1-100 chars)."),
    trigger: { type: "string", enum: ["keyword", "spam", "keyword_preset", "mention_spam", "member_profile"], description: "create: trigger type." },
    enabled: bool("Enable or disable the rule."),
    keywords: strList("create: keyword filter."),
    regex: strList("create: regex patterns."),
    allow: strList("create: allow list."),
    presets: { type: "array", items: { type: "string", enum: ["profanity", "sexual_content", "slurs"] }, description: "create (keyword_preset): presets." },
    mentionLimit: num("create (mention_spam): max unique mentions per message (1-50)."),
    actions: ACTIONS_SCHEMA,
    exemptRoles: strList("create: exempt role ids."),
    exemptChannels: strList("create: exempt channel ids."),
    keywordsAdd: strList("edit: keywords to add."),
    keywordsRemove: strList("edit: keywords to remove."),
    regexAdd: strList("edit: regex patterns to add."),
    regexRemove: strList("edit: regex patterns to remove."),
    allowAdd: strList("edit: allow-list entries to add."),
    allowRemove: strList("edit: allow-list entries to remove."),
    exemptRolesAdd: strList("edit: exempt roles to add."),
    exemptRolesRemove: strList("edit: exempt roles to remove."),
    exemptChannelsAdd: strList("edit: exempt channels to add."),
    exemptChannelsRemove: strList("edit: exempt channels to remove."),
  },
);

export const draftServerSettingsEntry = draftEntry(
  "draft_server_settings",
  [
    "Add server-settings changes to the draft.",
    "Kind: server.edit {verificationLevel?, explicitContentFilter?, defaultNotifications?, systemChannel?, systemChannelSuppress?, rulesChannel?, publicUpdatesChannel?, safetyAlertsChannel?, afkChannel?, afkTimeoutSeconds?}.",
    'Channel fields take a channel id, or "none" to unset; rules/updates/safety-alerts channels need a Community server.',
    "systemChannelSuppress lists every system message to suppress (the full set, not a delta).",
    "Use a single server.edit per draft with every setting in it.",
  ].join(" "),
  {
    verificationLevel: { type: "string", enum: ["none", "low", "medium", "high", "very_high"] },
    explicitContentFilter: { type: "string", enum: ["disabled", "members_without_roles", "all_members"] },
    defaultNotifications: { type: "string", enum: ["all_messages", "only_mentions"] },
    systemChannel: idOrNone("System messages channel."),
    systemChannelSuppress: { type: "array", items: { type: "string", enum: ["join", "boost", "setup_tips", "join_replies"] }, description: "System messages to suppress." },
    rulesChannel: idOrNone("Rules channel (Community)."),
    publicUpdatesChannel: idOrNone("Community updates channel."),
    safetyAlertsChannel: idOrNone("Safety alerts channel (Community)."),
    afkChannel: idOrNone("AFK voice channel."),
    afkTimeoutSeconds: num("AFK timeout seconds: 60, 300, 900, 1800 or 3600."),
  },
);

const NO_PARAMS = { type: "object", properties: {}, required: [] };

export const submitChangesEntry: ToolEntry<"serverActions"> = {
  name: "submit_changes",
  definition: {
    name: "submit_changes",
    description:
      "Validate the whole draft against the server's live state and post ONE approval card in this thread. Call it once, after the full plan is drafted. It does not apply anything: a person with the required permissions approves or rejects the card in Discord, and you'll get a system note with the outcome.",
    parameters: NO_PARAMS,
  },
  requiresHosts: ["serverActions"],
  async execute(_input, ctx: Ctx) {
    const result = await ctx.serverActions.submit({ ownerTainted: ctx.owner === null });
    if ("errors" in result) {
      return {
        content: `Not submitted. The draft is unchanged; fix it with discard_draft and re-draft the corrected plan, then call submit_changes again:\n${result.errors.map((e) => `- ${e}`).join("\n")}`,
      };
    }
    return {
      content: [
        `Queued for approval (#${result.approvalId}). NOT applied yet: a person with the required permissions must approve it in Discord. Do not re-propose or re-check until it's decided.`,
        ...result.lines.map((l) => `- ${l}`),
      ].join("\n"),
    };
  },
};

export const discardDraftEntry: ToolEntry<"serverActions"> = {
  name: "discard_draft",
  definition: { name: "discard_draft", description: "Clear every op from this turn's unsubmitted draft (nothing was posted or applied).", parameters: NO_PARAMS },
  requiresHosts: ["serverActions"],
  async execute(_input, ctx: Ctx) {
    const n = ctx.serverActions.discardDraft();
    return { content: n === 0 ? "The draft was already empty." : `Discarded ${n} op(s) from the draft. Nothing was posted or applied.` };
  },
};

export const listPendingApprovalsEntry: ToolEntry<"serverActions"> = {
  name: "list_pending_approvals",
  definition: {
    name: "list_pending_approvals",
    description: "List server-configuration change requests in this server still waiting for approval. Check this before proposing something that may already be queued.",
    parameters: NO_PARAMS,
  },
  requiresHosts: ["serverActions"],
  async execute(_input, ctx: Ctx) {
    const pending = await ctx.serverActions.listPending();
    if (pending.length === 0) return { content: "(no pending approvals)" };
    return {
      content: pending
        .map((p) => [`#${p.id} requested by u:${p.requesterId}, expires t:${Math.floor(p.expiresAt / 1000)}:R`, ...p.lines.map((l) => `  - ${l}`)].join("\n"))
        .join("\n"),
    };
  },
};

// ── Reads ───────────────────────────────────────────────────────────────────

const READ_NOTE = "Read-only.";

function list(items: string[]): string {
  return items.length ? items.join(", ") : "(none)";
}

function onOff(v: boolean): string {
  return v ? "yes" : "no";
}

export const getChannelConfigEntry: ToolEntry<"serverActions"> = {
  name: "get_channel_config",
  definition: {
    name: "get_channel_config",
    description: `Full settings of one channel: type, category, position, slowmode, NSFW, bitrate, user limit, thread defaults, whether its permissions are synced with the category, and forum tags with their ids. ${READ_NOTE}`,
    parameters: { type: "object", properties: { channel_id: id("Channel id.") }, required: ["channel_id"] },
  },
  requiresHosts: ["serverActions"],
  async execute(input, ctx: Ctx) {
    const c = await ctx.serverActions.getChannelConfig(input.channel_id as string);
    if ("error" in c) return { content: c.error };
    const lines = [
      `c:${c.id} #${c.name} [${c.type}]${c.isPrivate ? " private" : ""}`,
      `category: ${c.parentId ? `c:${c.parentId}${c.parentName ? ` (${c.parentName})` : ""}` : "(none)"}`,
      `position: ${c.position}`,
      `permissions synced with category: ${c.permissionsLocked === null ? "n/a" : onOff(c.permissionsLocked)} (${c.overwriteCount} overwrite(s))`,
    ];
    if (c.topic !== undefined) lines.push(`topic: ${c.topic ?? "(none)"}`);
    if (c.slowmodeSeconds !== undefined) lines.push(`slowmode: ${c.slowmodeSeconds}s`);
    if (c.nsfw !== undefined) lines.push(`nsfw: ${onOff(c.nsfw)}`);
    if (c.bitrate !== undefined) lines.push(`bitrate: ${c.bitrate}`);
    if (c.userLimit !== undefined) lines.push(`user limit: ${c.userLimit || "unlimited"}`);
    if (c.defaultAutoArchiveMinutes !== undefined) lines.push(`default auto-archive: ${c.defaultAutoArchiveMinutes ?? "default"} min`);
    if (c.defaultThreadSlowmodeSeconds !== undefined) lines.push(`default thread slowmode: ${c.defaultThreadSlowmodeSeconds ?? 0}s`);
    if (c.forumTags) {
      lines.push(`forum tags (${c.forumTags.length}):`);
      for (const t of c.forumTags) lines.push(`  ${t.name} (tag:${t.id})${t.emoji ? ` ${t.emoji}` : ""}${t.moderated ? " [moderated]" : ""}`);
    }
    return { content: lines.join("\n") };
  },
};

export const getChannelTreeEntry: ToolEntry<"serverActions"> = {
  name: "get_channel_tree",
  definition: {
    name: "get_channel_tree",
    description: `Every channel in sidebar order, including empty categories and voice/stage channels, with a [synced] marker where a channel's permissions match its category. ${READ_NOTE}`,
    parameters: NO_PARAMS,
  },
  requiresHosts: ["serverActions"],
  async execute(_input, ctx: Ctx) {
    const tree = await ctx.serverActions.getChannelTree();
    if ("error" in tree) return { content: tree.error };
    if (tree.length === 0) return { content: "(no channels)" };
    return {
      content: tree
        .map((c) => {
          const marks = [c.type, ...(c.isPrivate ? ["private"] : []), ...(c.synced === true ? ["synced"] : c.synced === false ? ["not synced"] : [])];
          const indent = c.type !== "category" && c.parentId ? "  " : "";
          return `${indent}${c.type === "category" ? "▸ " : "#"}${c.name} (c:${c.id}) [${marks.join(", ")}]`;
        })
        .join("\n"),
    };
  },
};

export const getRoleDetailsEntry: ToolEntry<"serverActions"> = {
  name: "get_role_details",
  definition: {
    name: "get_role_details",
    description: `Roles with position, colors, hoist/mentionable/managed and permission names, highest first, including @everyone. Pass role_id for one role, omit it for all. ${READ_NOTE}`,
    parameters: { type: "object", properties: { role_id: id("Optional role id.") }, required: [] },
  },
  requiresHosts: ["serverActions"],
  async execute(input, ctx: Ctx) {
    const roles = await ctx.serverActions.getRoleDetails(input.role_id as string | undefined);
    if ("error" in roles) return { content: roles.error };
    if (roles.length === 0) return { content: "(no roles)" };
    const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;
    return {
      content: roles
        .map((r) => {
          const flags = [r.hoist && "hoisted", r.mentionable && "mentionable", r.managed && "managed (bot/integration, read-only)", r.unicodeEmoji && `emoji ${r.unicodeEmoji}`].filter(Boolean);
          const colors = r.colors.primary ? [r.colors.primary, r.colors.secondary, r.colors.tertiary].filter((c): c is number => c != null).map(hex).join("→") : "none";
          return [
            `${r.isEveryone ? "@everyone" : r.name} (r:${r.id}) position ${r.position} color ${colors}${flags.length ? ` [${flags.join(", ")}]` : ""}`,
            `  permissions: ${list(r.permissions)}`,
          ].join("\n");
        })
        .join("\n"),
    };
  },
};

function overwriteLine(o: ServerOverwriteInfo, guildId: string): string {
  const who = o.type === "role" ? (o.id === guildId ? "@everyone" : `r:${o.id}`) : `u:${o.id}`;
  return `  ${who}${o.name && o.id !== guildId ? ` (${o.name})` : ""} [${o.type}] allow: ${list(o.allow)} | deny: ${list(o.deny)}`;
}

export const getChannelPermissionsEntry: ToolEntry<"serverActions"> = {
  name: "get_channel_permissions",
  definition: {
    name: "get_channel_permissions",
    description: `A channel's permission overwrites per role/member, whether they're synced with its category, and what @everyone can effectively do there. ${READ_NOTE}`,
    parameters: { type: "object", properties: { channel_id: id("Channel id.") }, required: ["channel_id"] },
  },
  requiresHosts: ["serverActions"],
  async execute(input, ctx: Ctx) {
    const p = await ctx.serverActions.getChannelPermissions(input.channel_id as string);
    if ("error" in p) return { content: p.error };
    return {
      content: [
        `c:${p.channelId} #${p.channelName}${p.parentId ? ` in c:${p.parentId}` : ""} synced: ${p.permissionsLocked === null ? "n/a" : onOff(p.permissionsLocked)}`,
        `overwrites (${p.overwrites.length}):`,
        ...p.overwrites.map((o) => overwriteLine(o, ctx.space.spaceId)),
        `@everyone effective: ${list(p.everyoneEffective)}`,
      ].join("\n"),
    };
  },
};

export const getMemberPermissionsEntry: ToolEntry<"serverActions"> = {
  name: "get_member_permissions",
  definition: {
    name: "get_member_permissions",
    description: `A member's effective permissions in a channel (or server-wide when channel_id is omitted), their highest role, and whether they're admin or owner. ${READ_NOTE}`,
    parameters: {
      type: "object",
      properties: { user_id: id("Member user id."), channel_id: id("Optional channel id.") },
      required: ["user_id"],
    },
  },
  requiresHosts: ["serverActions"],
  async execute(input, ctx: Ctx) {
    const m = await ctx.serverActions.getMemberPermissions({ userId: input.user_id as string, channelId: input.channel_id as string | undefined });
    if ("error" in m) return { content: m.error };
    const lines = [
      `u:${m.userId} (${m.username}) in ${m.scope === "guild" ? "the server" : `c:${m.scope}`}`,
      `owner: ${onOff(m.isOwner)} · admin: ${onOff(m.isAdmin)} · highest role: r:${m.highestRole.id} (${m.highestRole.name}, position ${m.highestRole.position})`,
    ];
    if (m.timedOutUntil && m.timedOutUntil > Date.now()) lines.push(`timed out until t:${Math.floor(m.timedOutUntil / 1000)}:f`);
    lines.push(`permissions: ${list(m.permissions)}`);
    return { content: lines.join("\n") };
  },
};

export const getServerSettingsEntry: ToolEntry<"serverActions"> = {
  name: "get_server_settings",
  definition: {
    name: "get_server_settings",
    description: `Every setting draft_server_settings can change (values in the same terms), plus the moderation 2FA level and server features. ${READ_NOTE}`,
    parameters: NO_PARAMS,
  },
  requiresHosts: ["serverActions"],
  async execute(_input, ctx: Ctx) {
    const s = await ctx.serverActions.getServerSettings();
    if ("error" in s) return { content: s.error };
    const ch = (v: string | null) => (v ? `c:${v}` : "(none)");
    return {
      content: [
        `verificationLevel: ${s.verificationLevel}`,
        `explicitContentFilter: ${s.explicitContentFilter}`,
        `defaultNotifications: ${s.defaultNotifications}`,
        `systemChannel: ${ch(s.systemChannelId)}`,
        `systemChannelSuppress: ${list(s.systemChannelSuppress)}`,
        `rulesChannel: ${ch(s.rulesChannelId)}`,
        `publicUpdatesChannel: ${ch(s.publicUpdatesChannelId)}`,
        `safetyAlertsChannel: ${ch(s.safetyAlertsChannelId)}`,
        `afkChannel: ${ch(s.afkChannelId)}`,
        `afkTimeoutSeconds: ${s.afkTimeoutSeconds}`,
        `mfaLevel (2FA for moderation): ${s.mfaLevel}`,
        `features: ${list(s.features)}`,
      ].join("\n"),
    };
  },
};

function actionText(a: AutomodActionInfo): string {
  if (a.type === "send_alert_message") return `send_alert_message → c:${a.channelId ?? "?"}`;
  if (a.type === "timeout") return `timeout ${a.durationSeconds ?? "?"}s`;
  if (a.type === "block_message" && a.customMessage) return `block_message ("${a.customMessage}")`;
  return a.type;
}

export const getAutomodRuleEntry: ToolEntry<"serverActions"> = {
  name: "get_automod_rule",
  definition: {
    name: "get_automod_rule",
    description: `AutoMod rules. With rule_id: that rule in full (every keyword, regex and allow-list entry, presets, mention limit, actions, exemptions). Without: every rule with its id, trigger, status and counts. ${READ_NOTE}`,
    parameters: { type: "object", properties: { rule_id: id("Optional rule id.") }, required: [] },
  },
  requiresHosts: ["serverActions"],
  async execute(input, ctx: Ctx) {
    const ruleId = input.rule_id as string | undefined;
    const rules = await ctx.serverActions.getAutomodRules(ruleId);
    if ("error" in rules) return { content: rules.error };
    if (rules.length === 0) return { content: "(no automod rules configured)" };
    const head = (r: (typeof rules)[number]) => `rule "${r.name}" (id:${r.id}) [${r.trigger}] ${r.enabled ? "enabled" : "disabled"}`;
    if (!ruleId) {
      return {
        content: rules
          .map((r) => {
            const counts = [r.keywords.length && `${r.keywords.length} keyword(s)`, r.regex.length && `${r.regex.length} regex`, r.allow.length && `${r.allow.length} allowed`].filter(Boolean);
            return `${head(r)}${counts.length ? ` · ${counts.join(", ")}` : ""} · actions: ${list(r.actions.map(actionText))}`;
          })
          .join("\n"),
      };
    }
    const r = rules[0]!;
    const lines = [head(r)];
    if (r.keywords.length) lines.push(`keywords (${r.keywords.length}): ${r.keywords.join(", ")}`);
    if (r.regex.length) lines.push(`regex (${r.regex.length}): ${r.regex.join(" | ")}`);
    if (r.allow.length) lines.push(`allow (${r.allow.length}): ${r.allow.join(", ")}`);
    if (r.presets.length) lines.push(`presets: ${r.presets.join(", ")}`);
    if (r.mentionLimit !== null) lines.push(`mention limit: ${r.mentionLimit}${r.mentionRaidProtection ? " (raid protection on)" : ""}`);
    lines.push(`actions: ${list(r.actions.map(actionText))}`);
    lines.push(`exempt roles: ${list(r.exemptRoleIds.map((rid) => `r:${rid}`))}`);
    lines.push(`exempt channels: ${list(r.exemptChannelIds.map((cid) => `c:${cid}`))}`);
    return { content: lines.join("\n") };
  },
};

export const getBotPermissionsEntry: ToolEntry<"serverActions"> = {
  name: "get_bot_permissions",
  definition: {
    name: "get_bot_permissions",
    description: `The bot's own server permissions and highest role: the ceiling for what it can change (it can't edit roles at or above its highest role, or grant permissions it lacks). ${READ_NOTE}`,
    parameters: NO_PARAMS,
  },
  requiresHosts: ["serverActions"],
  async execute(_input, ctx: Ctx) {
    const b = await ctx.serverActions.getBotPermissions();
    if ("error" in b) return { content: b.error };
    return {
      content: [
        `bot u:${b.userId} · admin: ${onOff(b.isAdmin)} · highest role: r:${b.highestRole.id} (${b.highestRole.name}, position ${b.highestRole.position})`,
        `permissions: ${list(b.permissions)}`,
      ].join("\n"),
    };
  },
};

export const SERVER_ACTIONS_TOOL_ENTRIES: ToolEntry<"serverActions">[] = [
  getChannelConfigEntry,
  getChannelTreeEntry,
  getRoleDetailsEntry,
  getChannelPermissionsEntry,
  getMemberPermissionsEntry,
  getServerSettingsEntry,
  getAutomodRuleEntry,
  getBotPermissionsEntry,
  listPendingApprovalsEntry,
  draftChannelChangesEntry,
  draftPermissionChangesEntry,
  draftRoleChangesEntry,
  draftAutomodChangesEntry,
  draftServerSettingsEntry,
  submitChangesEntry,
  discardDraftEntry,
];
