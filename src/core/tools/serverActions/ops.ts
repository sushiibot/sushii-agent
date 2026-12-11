// Surface-neutral server-config ops: the shape the draft_* tools accept, the shape stored on a
// pending approval, and what the Discord engine executes. No discord.js imports here.

/** A channel/role/rule reference: a snowflake id, or `$ref:<name>` naming an entity created by an
 *  earlier op in the same batch. */
export type EntityRef = string;

export const REF_PREFIX = "$ref:";

export function isRef(value: string): boolean {
  return value.startsWith(REF_PREFIX);
}

/** Discord permission flag names, as in discord.js `PermissionFlagsBits` keys. */
export const PERMISSION_FLAGS = [
  "CreateInstantInvite", "KickMembers", "BanMembers", "Administrator", "ManageChannels", "ManageGuild",
  "AddReactions", "ViewAuditLog", "PrioritySpeaker", "Stream", "ViewChannel", "SendMessages",
  "SendTTSMessages", "ManageMessages", "EmbedLinks", "AttachFiles", "ReadMessageHistory",
  "MentionEveryone", "UseExternalEmojis", "ViewGuildInsights", "Connect", "Speak", "MuteMembers",
  "DeafenMembers", "MoveMembers", "UseVAD", "ChangeNickname", "ManageNicknames", "ManageRoles",
  "ManageWebhooks", "ManageGuildExpressions", "UseApplicationCommands", "RequestToSpeak",
  "ManageEvents", "ManageThreads", "CreatePublicThreads", "CreatePrivateThreads",
  "UseExternalStickers", "SendMessagesInThreads", "UseEmbeddedActivities", "ModerateMembers",
  "ViewCreatorMonetizationAnalytics", "UseSoundboard", "CreateGuildExpressions", "CreateEvents",
  "UseExternalSounds", "SendVoiceMessages", "SendPolls", "UseExternalApps", "PinMessages", "BypassSlowmode", "SetVoiceChannelStatus",
] as const;
export type PermissionFlag = (typeof PERMISSION_FLAGS)[number];

export type OverwriteSetting = "allow" | "deny" | "inherit";

export interface OverwriteTarget {
  type: "role" | "member";
  /** Role id (`guildId` = @everyone), member user id, or a `$ref:` to a role created earlier. */
  id: EntityRef;
}

export interface OverwriteSpec {
  target: OverwriteTarget;
  /** Only the flags listed change; unlisted flags keep their current setting. */
  flags: Partial<Record<PermissionFlag, OverwriteSetting>>;
}

export type CreatableChannelType = "text" | "voice" | "category" | "announcement" | "forum" | "stage";

// ── Channels ────────────────────────────────────────────────────────────────

export interface ChannelCreateOp {
  kind: "channel.create";
  /** Name later ops use as `$ref:<ref>`. */
  ref?: string;
  name: string;
  type: CreatableChannelType;
  parent?: EntityRef;
  topic?: string;
  slowmodeSeconds?: number;
  nsfw?: boolean;
  /** Folded into the create request so a private channel is never briefly public. */
  overwrites?: OverwriteSpec[];
}

export interface ChannelEditOp {
  kind: "channel.edit";
  channel: EntityRef;
  name?: string;
  topic?: string;
  slowmodeSeconds?: number;
  nsfw?: boolean;
  bitrate?: number;
  userLimit?: number;
  defaultAutoArchiveMinutes?: 60 | 1440 | 4320 | 10080;
  defaultThreadSlowmodeSeconds?: number;
  /** Only text ↔ announcement conversion is supported by Discord. */
  type?: "text" | "announcement";
}

export interface ChannelForumTagsOp {
  kind: "channel.forumTags";
  channel: EntityRef;
  add?: { name: string; emoji?: string; moderated?: boolean }[];
  rename?: { tagId: string; name: string }[];
}

export interface ChannelMoveOp {
  kind: "channel.move";
  channel: EntityRef;
  /** New category; `null` = top level; omitted = same category. */
  parent?: EntityRef | null;
  /** Place directly after this sibling; `null` = first in its group; omitted = end. */
  after?: EntityRef | null;
  /** Replace the channel's overwrites with the destination category's. */
  syncPermissions?: boolean;
}

export interface ChannelSyncOp {
  kind: "channel.sync";
  channel: EntityRef;
}

export interface ChannelCloneOp {
  kind: "channel.clone";
  ref?: string;
  source: EntityRef;
  name?: string;
}

// ── Permission overwrites ───────────────────────────────────────────────────

export interface OverwriteSetOp {
  kind: "overwrite.set";
  channel: EntityRef;
  target: OverwriteTarget;
  flags: Partial<Record<PermissionFlag, OverwriteSetting>>;
}

export interface OverwriteClearOp {
  kind: "overwrite.clear";
  channel: EntityRef;
  target: OverwriteTarget;
}

/** Preset: deny SendMessages, SendMessagesInThreads, CreatePublicThreads, CreatePrivateThreads and
 *  AddReactions for @everyone (or set them back to inherit when `unlock`). `allowRoles` get an
 *  explicit SendMessages allow so staff can still post. */
export interface ChannelLockOp {
  kind: "channel.lock";
  channel: EntityRef;
  unlock?: boolean;
  allowRoles?: EntityRef[];
}

// ── Roles ───────────────────────────────────────────────────────────────────

export interface RoleColors {
  primary: number;
  secondary?: number | null;
  tertiary?: number | null;
}

export interface RoleCreateOp {
  kind: "role.create";
  ref?: string;
  name: string;
  colors?: RoleColors;
  hoist?: boolean;
  mentionable?: boolean;
  permissions?: PermissionFlag[];
  /** Placement: directly below / above an existing role. Default: just above @everyone. */
  below?: EntityRef;
  above?: EntityRef;
}

export interface RoleEditOp {
  kind: "role.edit";
  role: EntityRef;
  name?: string;
  colors?: RoleColors;
  hoist?: boolean;
  mentionable?: boolean;
  unicodeEmoji?: string | null;
  permissionsAdd?: PermissionFlag[];
  permissionsRemove?: PermissionFlag[];
}

export interface RoleMoveOp {
  kind: "role.move";
  role: EntityRef;
  /** Exactly one of below / above. */
  below?: EntityRef;
  above?: EntityRef;
}

// ── AutoMod ─────────────────────────────────────────────────────────────────

export type AutomodTrigger = "keyword" | "spam" | "keyword_preset" | "mention_spam" | "member_profile";
export type AutomodPreset = "profanity" | "sexual_content" | "slurs";

export type AutomodActionSpec =
  | { type: "block_message"; customMessage?: string }
  | { type: "send_alert_message"; channel: EntityRef }
  | { type: "timeout"; durationSeconds: number }
  | { type: "block_member_interaction" };

export interface AutomodCreateOp {
  kind: "automod.create";
  ref?: string;
  name: string;
  trigger: AutomodTrigger;
  keywords?: string[];
  regex?: string[];
  allow?: string[];
  presets?: AutomodPreset[];
  mentionLimit?: number;
  actions: AutomodActionSpec[];
  exemptRoles?: EntityRef[];
  exemptChannels?: EntityRef[];
  enabled?: boolean;
}

export interface AutomodEditOp {
  kind: "automod.edit";
  rule: EntityRef;
  name?: string;
  enabled?: boolean;
  keywordsAdd?: string[];
  keywordsRemove?: string[];
  regexAdd?: string[];
  regexRemove?: string[];
  allowAdd?: string[];
  allowRemove?: string[];
  /** Replaces the action list when present. */
  actions?: AutomodActionSpec[];
  exemptRolesAdd?: EntityRef[];
  exemptRolesRemove?: EntityRef[];
  exemptChannelsAdd?: EntityRef[];
  exemptChannelsRemove?: EntityRef[];
}

// ── Server settings ─────────────────────────────────────────────────────────

export interface ServerEditOp {
  kind: "server.edit";
  verificationLevel?: "none" | "low" | "medium" | "high" | "very_high";
  explicitContentFilter?: "disabled" | "members_without_roles" | "all_members";
  defaultNotifications?: "all_messages" | "only_mentions";
  systemChannel?: EntityRef | null;
  /** Which system messages to suppress. */
  systemChannelSuppress?: ("join" | "boost" | "setup_tips" | "join_replies")[];
  rulesChannel?: EntityRef | null;
  publicUpdatesChannel?: EntityRef | null;
  safetyAlertsChannel?: EntityRef | null;
  afkChannel?: EntityRef | null;
  afkTimeoutSeconds?: 60 | 300 | 900 | 1800 | 3600;
}

export type ChannelOp = ChannelCreateOp | ChannelEditOp | ChannelForumTagsOp | ChannelMoveOp | ChannelSyncOp | ChannelCloneOp;
export type PermissionOp = OverwriteSetOp | OverwriteClearOp | ChannelLockOp;
export type RoleOp = RoleCreateOp | RoleEditOp | RoleMoveOp;
export type AutomodOp = AutomodCreateOp | AutomodEditOp;
export type ServerOp = ServerEditOp;

export type Op = ChannelOp | PermissionOp | RoleOp | AutomodOp | ServerOp;
export type OpKind = Op["kind"];

/** Which draft tool accepts which op kinds. */
export const OP_KINDS_BY_TOOL = {
  draft_channel_changes: ["channel.create", "channel.edit", "channel.forumTags", "channel.move", "channel.sync", "channel.clone"],
  draft_permission_changes: ["overwrite.set", "overwrite.clear", "channel.lock"],
  draft_role_changes: ["role.create", "role.edit", "role.move"],
  draft_automod_changes: ["automod.create", "automod.edit"],
  draft_server_settings: ["server.edit"],
} as const satisfies Record<string, readonly OpKind[]>;

/** The entity kind a create op's `ref` names. */
export const REF_ENTITY_BY_KIND: Partial<Record<OpKind, "channel" | "role" | "automodRule">> = {
  "channel.create": "channel",
  "channel.clone": "channel",
  "role.create": "role",
  "automod.create": "automodRule",
};
