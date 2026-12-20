// Host member declarations, added to the frozen marker interfaces (contracts.ts §7) via module
// augmentation. `ctx.discord` etc. would otherwise type as the bare `{ readonly _discord: unique
// symbol }` marker — augmenting is the only way to give it real members without editing the
// frozen file. Concrete implementations belong to the surface (U4 for Discord); this module only
// pins the shape each tool entry is written against.
//
// All types are neutral (strings, numbers, plain objects) — no discord.js in signatures.
import type { SandboxBackend, SandboxLimits, SandboxModel } from "../../sandbox/types.ts";
import type { AddOpsResult, DraftTool } from "./serverActions/schema.ts";

// Inlined rather than imported from src/tools/listAutomodRules.ts — that file pulls in
// discord-api-types transitively, which would leak a discord.js-adjacent import into core.
export interface AutomodActionInfo {
  type: "block_message" | "send_alert_message" | "timeout" | "block_member_interaction" | "unknown";
  channelId?: string;
  durationSeconds?: number;
  customMessage?: string;
}

export interface DiscordMessageResult {
  discordId: string;
  channelId: string;
  authorId: string;
  authorUsername: string | null;
  authorDisplayName: string | null;
  content: string;
  replyToId: string | null;
  createdAt: number;
  editedAt: number | null;
}

export interface DiscordChannelInfo {
  id: string;
  name: string;
  type: string;
  isPrivate: boolean;
  topic?: string;
  categoryId?: string;
  categoryName?: string;
}

export interface DiscordChannelDetail extends DiscordChannelInfo {
  parentChannelId?: string;
  parentChannelName?: string;
}

export interface DiscordRoleInfo {
  id: string;
  name: string;
  position: number;
  color?: string;
  isAdmin: boolean;
  isModerator: boolean;
}

export interface DiscordGuildInfo {
  id: string;
  name: string;
  ownerId: string;
  createdAt: number;
  memberCount: number;
  verificationLevel: string;
  boostTier: number;
  boostCount: number;
  description?: string;
  preferredLocale: string;
  features: string[];
}

export interface DiscordMemberInfo {
  userId: string;
  username?: string;
  displayName?: string;
  joinedAt?: number | null;
  roles?: { id: string; name: string }[];
  isStillInServer: boolean;
  avatarUrl?: string;
}

export interface DiscordAuditLogEntry {
  createdAt: number;
  action: string;
  executorId: string | null;
  executorUsername: string | null;
  targetId: string | null;
  reason: string | null;
  changes: { key: string; old: unknown; new: unknown }[];
}

export interface DiscordAutomodRuleInfo {
  id: string;
  name: string;
  triggerType: string;
  enabled: boolean;
  keywordFilter: string[];
  regexPatterns: string[];
  allowList: string[];
  actions: AutomodActionInfo[];
  exemptRoleIds: string[];
  exemptChannelIds: string[];
}

export interface DiscordTimeoutResult {
  userId: string;
  durationMs: number;
  expiresAt: number;
  dryRun?: boolean;
}

export interface DiscordDeleteMessagesResult {
  requested: number;
  bulkDeleted: number;
  sequentialDeleted: number;
  errors: number;
  deleted: { id: string; content: string }[];
  dryRun?: boolean;
}

export interface DiscordSendAlertResult {
  messageId: string;
}

/** Guild-scoped moderation settings, resolved by the surface from config.guildConfig. */
export interface DiscordModerationConfig {
  modImmuneRoleIds: string[];
  alertsChannelId?: string;
  modRoleId?: string;
  autoModDryRun?: boolean;
}

/** Threading fields for an auto-mod-triggered alert; absent for a manually-invoked run. Mirrors
 *  the same fields on AutoModTrigger (contracts.ts §2) — the surface (U4) carries them from
 *  `inbound.platform.autoModTrigger` into this anchor when wiring send_alert_message's ctx. */
export interface DiscordAutoModAnchor {
  anchorMessageId?: string;
  incidentChannelId?: string;
  triggerMessageId?: string;
}

export interface DiscordAttachmentInfo {
  id: string;
  name: string;
  url: string;
  contentType: string | null;
  size: number;
}

export interface DiscordImageSource {
  channelId: string;
  messageId: string;
}

export interface LocalTaskApproval {
  followUp?: boolean;
  ownerId: string;
  conversationId: string;
  project: string;
  title: string;
  prompt: string;
  signal?: AbortSignal;
}

export interface ServerRoleRef {
  id: string;
  name: string;
  position: number;
}

export interface ServerChannelConfig {
  id: string;
  name: string;
  type: string;
  parentId: string | null;
  parentName?: string;
  position: number;
  isPrivate: boolean;
  /** Whether overwrites match the parent category's; null when the channel has no parent. */
  permissionsLocked: boolean | null;
  overwriteCount: number;
  topic?: string | null;
  slowmodeSeconds?: number;
  nsfw?: boolean;
  bitrate?: number;
  userLimit?: number;
  defaultAutoArchiveMinutes?: number | null;
  defaultThreadSlowmodeSeconds?: number | null;
  forumTags?: { id: string; name: string; emoji?: string; moderated: boolean }[];
}

export interface ServerChannelTreeEntry {
  id: string;
  name: string;
  type: string;
  parentId: string | null;
  position: number;
  isPrivate: boolean;
  /** Overwrites match the parent category's; null for categories and top-level channels. */
  synced: boolean | null;
}

export interface ServerRoleDetail {
  id: string;
  name: string;
  position: number;
  isEveryone: boolean;
  colors: { primary: number; secondary: number | null; tertiary: number | null };
  hoist: boolean;
  mentionable: boolean;
  managed: boolean;
  unicodeEmoji: string | null;
  permissions: string[];
}

export interface ServerOverwriteInfo {
  type: "role" | "member";
  id: string;
  name?: string;
  allow: string[];
  deny: string[];
}

export interface ServerChannelPermissions {
  channelId: string;
  channelName: string;
  parentId: string | null;
  permissionsLocked: boolean | null;
  overwrites: ServerOverwriteInfo[];
  /** What @everyone can do in this channel after overwrites. */
  everyoneEffective: string[];
}

export interface ServerMemberPermissions {
  userId: string;
  username: string;
  /** "guild", or the channel id the permissions were computed in. */
  scope: string;
  permissions: string[];
  isOwner: boolean;
  isAdmin: boolean;
  highestRole: ServerRoleRef;
  timedOutUntil: number | null;
}

/** Values use the same strings `server.edit` accepts. */
export interface ServerSettingsInfo {
  verificationLevel: string;
  explicitContentFilter: string;
  defaultNotifications: string;
  systemChannelId: string | null;
  systemChannelSuppress: string[];
  rulesChannelId: string | null;
  publicUpdatesChannelId: string | null;
  safetyAlertsChannelId: string | null;
  afkChannelId: string | null;
  afkTimeoutSeconds: number;
  mfaLevel: "none" | "elevated";
  features: string[];
}

/** Trigger and action names use the same strings `automod.create` accepts. */
export interface ServerAutomodRuleDetail {
  id: string;
  name: string;
  trigger: string;
  enabled: boolean;
  creatorId: string;
  keywords: string[];
  regex: string[];
  allow: string[];
  presets: string[];
  mentionLimit: number | null;
  mentionRaidProtection: boolean | null;
  actions: AutomodActionInfo[];
  exemptRoleIds: string[];
  exemptChannelIds: string[];
}

export interface ServerBotPermissions {
  userId: string;
  permissions: string[];
  isAdmin: boolean;
  highestRole: ServerRoleRef;
}

export interface PendingApprovalInfo {
  id: string;
  requesterId: string;
  lines: string[];
  expiresAt: number;
}

declare module "../contracts.ts" {
  interface ServerActionsHost {
    /** Synchronous: parallel draft calls in one step must land in call order. */
    addOps(tool: DraftTool, ops: unknown[]): AddOpsResult;
    discardDraft(): number;
    submit(args: { ownerTainted: boolean }): Promise<{ approvalId: string; lines: string[] } | { errors: string[] }>;
    listPending(): Promise<PendingApprovalInfo[]>;
    getChannelConfig(channelId: string): Promise<ServerChannelConfig | { error: string }>;
    getChannelTree(): Promise<ServerChannelTreeEntry[] | { error: string }>;
    /** One role, or every role (including @everyone) highest first when omitted. */
    getRoleDetails(roleId?: string): Promise<ServerRoleDetail[] | { error: string }>;
    getChannelPermissions(channelId: string): Promise<ServerChannelPermissions | { error: string }>;
    getMemberPermissions(args: { userId: string; channelId?: string }): Promise<ServerMemberPermissions | { error: string }>;
    getServerSettings(): Promise<ServerSettingsInfo | { error: string }>;
    /** One rule, or every rule when omitted. */
    getAutomodRules(ruleId?: string): Promise<ServerAutomodRuleDetail[] | { error: string }>;
    getBotPermissions(): Promise<ServerBotPermissions | { error: string }>;
  }

  interface DiscordToolHost {
    searchDiscussions?(args: { query: string; history?: boolean; offset?: number; channel_id?: string; author_id?: string }, signal?: AbortSignal): Promise<string>;
    saveServerMemory?(title: string, signal?: AbortSignal): Promise<boolean>;
    confirmServerMemory?(authorId: string, change: { title: string; before: string | null; after: string | null; signal?: AbortSignal }): Promise<boolean>;
    /** True only for an explicit owner click on this exact task preview. */
    confirmLocalTask?(request: LocalTaskApproval): Promise<boolean>;

    fetchChannelMessages(args: {
      channelId: string;
      messageId?: string;
      before?: string;
      after?: string;
      around?: string;
      limit?: number;
    }): Promise<DiscordMessageResult[] | { error: string }>;

    searchGuildMessages(args: {
      content?: string;
      authorId?: string;
      channelId?: string;
      has?: string;
      limit?: number;
      offset?: number;
      sortBy?: "timestamp" | "relevance";
      sortOrder?: "asc" | "desc";
    }): Promise<{ messages: DiscordMessageResult[]; totalResults: number } | { error: string }>;

    listGuildChannels(): Promise<DiscordChannelInfo[] | { error: string }>;
    getChannelInfo(channelId: string): Promise<DiscordChannelDetail | { error: string }>;
    listGuildRoles(): Promise<DiscordRoleInfo[] | { error: string }>;
    getGuildInfo(): Promise<DiscordGuildInfo | { error: string }>;
    getCurrentMemberInfo(userId: string): Promise<DiscordMemberInfo>;

    searchAuditLog(args: {
      actionType?: string;
      executorId?: string;
      targetId?: string;
      limit?: number;
    }): Promise<DiscordAuditLogEntry[]>;

    listAutomodRules(): Promise<DiscordAutomodRuleInfo[] | { error: string }>;

    getModerationConfig(): DiscordModerationConfig | null;

    timeoutMember(args: {
      userId: string;
      durationMs: number;
      reason?: string;
      modImmuneRoleIds: string[];
      dryRun?: boolean;
    }): Promise<DiscordTimeoutResult | { error: string }>;

    /** `candidates` are pre-selected message IDs (from MessageCacheHost.findDeletableMessages) with
     *  their content, for reporting; the host performs the bulk/sequential split and deletion. */
    deleteMemberMessages(args: {
      channelId: string;
      candidates: { id: string; content: string; createdAt: number }[];
      dryRun?: boolean;
    }): Promise<DiscordDeleteMessagesResult | { error: string }>;

    sendAlertMessage(args: {
      findings: string;
      action: string;
      alertsChannelId: string;
      modRoleId: string;
      dryRun?: boolean;
      anchor?: DiscordAutoModAnchor;
    }): Promise<DiscordSendAlertResult | { error: string }>;

    /** Re-fetches the message live (bypassing cache) and returns its current image attachment/component URLs. */
    fetchMessageAttachments?(source: DiscordImageSource): Promise<DiscordAttachmentInfo[] | { error: string }>;
    fetchMessageImageUrls(source: DiscordImageSource): Promise<string[] | { error: string }>;
  }

  interface MessageCacheHost {
    searchMessages(args: {
      query?: string;
      userIds?: string[];
      channelId?: string;
      since?: number;
      until?: number;
      limit?: number;
      isAutomod?: boolean;
      includeBots?: boolean;
    }): DiscordMessageResult[] | { error: string };

    getConversationContext(args: { messageId: string; window?: number }): DiscordMessageResult[] | { error: string };

    getUserProfile(userId: string): {
      summary: { first_seen: number | null; last_seen: number | null; total_messages: number; channel_count: number } | null;
      channelDistribution: { channel_id: string; count: number }[];
      dailyActivity: { day: string; count: number }[];
    };

    getRecentActivity(args: { userId: string; days?: number; limit?: number }): DiscordMessageResult[];

    resolveUsersByName(args: { name: string; days?: number; limit?: number }): {
      author_id: string;
      author_username: string | null;
      author_display_name: string | null;
      last_active: number;
      message_count: number;
    }[];

    /** For `delete_user_messages`, which selects candidates from the cache before deleting live. */
    findDeletableMessages(args: { userId: string; channelId: string; limit: number }): Promise<{ discord_id: string; content: string; created_at: number }[]>;
  }

  /** Present only where a sandbox is configured, which is what makes sandbox_agent opt-in. */
  interface SandboxHost {
    backend: SandboxBackend;
    maxConcurrent: number;
    model: SandboxModel;
    limits?: Partial<SandboxLimits>;
    /** Override both run and check waits for short polling in tests. */
    defaultWaitMs?: number;
  }

  interface ToolHosts {
    sandbox?: SandboxHost;
  }

  interface FsHost {
    /** Human label for what this filesystem holds (e.g. "this server's wiki") — for tool output. */
    label: string;
    /** One directory level (default: the root). Directories in the result end with "/". */
    list(dir?: string): Promise<{ path: string; isDir: boolean }[] | null>;
    /** ripgrep matches under the root; each carries a tappable URL where the root can derive one. */
    grep(pattern: string, limit?: number): Promise<{ path: string; line: number; text: string; url?: string }[]>;
    /** Full content of one file by root-relative path, or null if missing / out of the root. */
    read(path: string): Promise<{ content: string; url?: string } | null>;
  }

  interface SushiMcpHost {
    getUserModHistory(args: { userId: string; limit?: number; beforeCaseId?: string }, signal?: AbortSignal): Promise<
      { caseId: string; action: string; userId: string; userTag: string; actionTime: number; executorId?: string; reason?: string }[]
    >;
    getUserCrossServerBans(userId: string, signal?: AbortSignal): Promise<
      { guildId: string; guildName?: string; guildMembers: number; lookupDetailsOptIn: boolean; actionTime?: number; reason?: string }[]
    >;
    getGuildRecentCases(limit?: number, signal?: AbortSignal): Promise<
      { caseId: string; action: string; userId: string; userTag: string; actionTime: number; executorId?: string; reason?: string }[]
    >;
  }
}

// Re-export so consumers only need to import from this module for both the augmented types
// (side-effect import below) and the plain helper types above.
export type {};
