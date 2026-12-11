// Contracts shared by the server-actions engine: the batch framework (batch.ts, approver.ts,
// apply.ts, layout.ts) and the per-domain op handlers (handlers/*.ts).
import type { Guild, GuildMember } from "discord.js";
import type { Op, OpKind, PermissionFlag } from "../../../core/tools/serverActions/ops.ts";

// ── Scopes and requirements ──────────────────────────────────────────────────

/** Where a permission is evaluated. A channel scope uses `member.permissionsIn(channel)`; for a
 *  channel created earlier in the batch, `channelId` is the nearest existing ancestor (its
 *  parent category) or the scope is `guild` when it has none. */
export type PermissionScope =
  | { kind: "guild" }
  | { kind: "channel"; channelId: string };

export interface RequiredPermission {
  scope: PermissionScope;
  permissions: PermissionFlag[];
}

/** Permission bits an op changes (granted or revoked, on a role or an overwrite). The approver
 *  must hold every one in `scope` unless they are Administrator or the guild owner. */
export interface ToggledPermissions {
  scope: PermissionScope;
  bits: PermissionFlag[];
}

/** Role-hierarchy constraint: the approver's (and the bot's) highest role must be strictly above
 *  every listed role, using live positions at click time. For a reorder, `roleIds` holds the
 *  moved role AND the role it is placed directly below/above, which bounds the destination. */
export interface HierarchyRequirement {
  roleIds: string[];
}

export type WarningKind =
  | "private_to_public"
  | "lock_incomplete"
  | "risky_grant"
  | "everyone_changed"
  | "many_channels"
  | "automod_disabled"
  | "unsynced_children"
  | "no_effect";

export interface Warning {
  kind: WarningKind;
  /** One line of Discord markdown, no leading emoji (layout adds ⚠️). */
  text: string;
}

// ── Prepared ops (JSON-serialisable: stored on the pending approval) ─────────

export type DetailBlock =
  | { kind: "text"; text: string }
  /** Rendered as a ```diff block. Lines start with "+ ", "- " or "  ". */
  | { kind: "diff"; title?: string; lines: string[] };

export interface PreparedOp {
  index: number;
  op: Op;
  /** One plain-English Discord-markdown line for the card, e.g. "**Lock <#123>**: only <@&456> can post". */
  summary: string;
  /** Exact changes for the Details view. */
  detail: DetailBlock[];
  required: RequiredPermission[];
  toggled: ToggledPermissions[];
  hierarchy?: HierarchyRequirement;
  warnings: Warning[];
  /** Indexes of earlier ops whose `$ref` this op uses. Filled in by the batch framework. */
  dependsOn: number[];
  /** Handler-private before-state of exactly the fields/overwrites this op touches; `apply`
   *  compares live state against it to detect drift. Must be JSON-serialisable. */
  snapshot: unknown;
}

export interface PreparedBatch {
  ops: PreparedOp[];
  /** Union of all ops' `required`, merged per scope, for the card's "Needs …" line. */
  required: RequiredPermission[];
  warnings: Warning[];
  preparedAt: number;
}

// ── Handler contexts ────────────────────────────────────────────────────────

/** What an earlier create op will produce. */
export interface RefInfo {
  name: string;
  entity: "channel" | "role" | "automodRule";
  opIndex: number;
  /** For channel refs: the category it will live in (an existing id), if any. */
  parentId?: string;
  /** For channel refs: whether it is itself a category. */
  isCategory?: boolean;
}

export interface PrepareContext {
  guild: Guild;
  /** The bot's own member, force-fetched. */
  me: GuildMember;
  /** Refs declared by ops before this one, by name (without the `$ref:` prefix). */
  refs: ReadonlyMap<string, RefInfo>;
  /** Display label for an id or `$ref:` (channel mention, role mention, "new channel #x", …). */
  label(ref: string, entity: "channel" | "role" | "automodRule" | "member"): string;
}

export interface ApplyContext {
  guild: Guild;
  me: GuildMember;
  /** Resolves an id or a `$ref:` to the concrete id created earlier in this apply. Throws
   *  `SkippedError` if the referenced op did not succeed. */
  resolve(ref: string): string;
  /** X-Audit-Log-Reason value for every write this op makes. */
  reason: string;
}

export interface ApplyOutcome {
  /** Id of the entity a create/clone op produced (registered for later `$ref:` lookups). */
  createdId?: string;
  /** Optional short note appended to the op's ✅ line. */
  note?: string;
}

/** Thrown by `apply` when live state no longer matches the snapshot. Nothing was written. */
export class DriftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DriftError";
  }
}

/** Thrown by `apply` when some writes landed before a later one failed. */
export class PartialError extends Error {
  constructor(message: string, public readonly createdId?: string) {
    super(message);
    this.name = "PartialError";
  }
}

/** Thrown by `ApplyContext.resolve` when a referenced op failed or was skipped. */
export class SkippedError extends Error {
  constructor(public readonly dependsOnIndex: number) {
    super(`depends on op ${dependsOnIndex + 1}`);
    this.name = "SkippedError";
  }
}

export interface OpHandler<K extends OpKind = OpKind> {
  kinds: readonly K[];
  /** Validate against live state, check the bot can do it (permissions + hierarchy), and describe
   *  it. Return an error string (shown to the model) when it can't be proposed. */
  prepare(ctx: PrepareContext, op: Extract<Op, { kind: K }>, index: number): Promise<Omit<PreparedOp, "dependsOn"> | { error: string }>;
  /** Re-check the bot's permissions/hierarchy, compare live state against `prepared.snapshot`
   *  (throw DriftError on mismatch), then write with `ctx.reason`. Throw on API failure. */
  apply(ctx: ApplyContext, prepared: PreparedOp): Promise<ApplyOutcome>;
}

// ── Outcomes ────────────────────────────────────────────────────────────────

export type OpResult =
  | { index: number; status: "applied"; note?: string; createdId?: string }
  | { index: number; status: "failed"; error: string }
  | { index: number; status: "drifted"; error: string }
  /** Some writes landed, then one failed; `createdId` is set when an entity was created. */
  | { index: number; status: "partial"; error: string; createdId?: string }
  | { index: number; status: "skipped"; dependsOn: number };

export type ApproverCheck =
  | { ok: true }
  | { ok: false; reason: ApproverDenial };

export type ApproverDenial =
  | { kind: "missing_permissions"; missing: RequiredPermission[] }
  | { kind: "cannot_grant"; bits: PermissionFlag[] }
  | { kind: "role_too_low"; roleId: string }
  | { kind: "timed_out"; until: number }
  | { kind: "not_member" };

// ── Stored approval (persistence row, decoded) ──────────────────────────────

export type ApprovalStatus = "pending" | "applying" | "applied" | "partial" | "failed" | "rejected" | "expired" | "interrupted";

export interface StoredApproval {
  /** Short random id (base36, 10 chars); also the button customId payload. */
  id: string;
  guildId: string;
  /** Thread (conversation) the card was posted in. */
  threadId: string;
  messageId: string | null;
  requesterId: string;
  /** True when a second user interjected mid-turn (ctx.owner was null). */
  requesterTainted: boolean;
  batch: PreparedBatch;
  status: ApprovalStatus;
  results: OpResult[] | null;
  decidedBy: string | null;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
}

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/** Button customId: `sa:<id>:<action>` (≤ 100 chars). */
export const SA_BTN_PREFIX = "sa:";
export type ApprovalButtonAction = "approve" | "reject" | "details";

export type { Guild, GuildMember };
