// Validation for the draft_* tools: the JSON schemas the model sees are flat and permissive, so
// every op is checked here (shape, kind-per-tool, limits) and against the rest of the draft.
import { z } from "zod";
import { OP_KINDS_BY_TOOL, PERMISSION_FLAGS, isRef, type Op, type OpKind } from "./ops.ts";

export type DraftTool = keyof typeof OP_KINDS_BY_TOOL;

export const DRAFT_CAP = 50;
export const REF_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const ID = /^\d{1,20}$/;
const REF = /^\$ref:[A-Za-z0-9_-]{1,64}$/;

const entity = z.string().refine((v) => ID.test(v) || REF.test(v), { message: 'must be an ID (digits only) or "$ref:<name>"' });
const id = z.string().regex(ID, "must be an ID (digits only)");
const refName = z.string().regex(REF_NAME_PATTERN, 'must be 1-64 letters, digits, "_" or "-" (no "$ref:" prefix)');
const int = (min: number, max: number) => z.number().int().min(min).max(max);
const text = (min: number, max: number) => z.string().min(min).max(max);
const perm = z.enum(PERMISSION_FLAGS);
const flags = z
  .record(perm, z.enum(["allow", "deny", "inherit"]))
  .refine((f) => Object.keys(f).length > 0, { message: "must set at least one permission flag" });
const target = z
  .object({ type: z.enum(["role", "member"]), id: entity })
  .strict()
  .refine((t) => t.type !== "member" || !isRef(t.id), { message: "a member target must be a user ID, not a $ref", path: ["id"] });
const channelType = z.enum(["text", "voice", "category", "announcement", "forum", "stage"]);
const archive = z.union([z.literal(60), z.literal(1440), z.literal(4320), z.literal(10080)]);
const colors = z
  .object({ primary: int(0, 0xffffff), secondary: int(0, 0xffffff).nullable().optional(), tertiary: int(0, 0xffffff).nullable().optional() })
  .strict();

// Discord limits, kept in step with the engine's handlers.
const keyword = text(1, 60);
const regex = text(1, 260);
const action = z.discriminatedUnion("type", [
  z.object({ type: z.literal("block_message"), customMessage: text(1, 150).optional() }).strict(),
  z.object({ type: z.literal("send_alert_message"), channel: entity }).strict(),
  z.object({ type: z.literal("timeout"), durationSeconds: int(1, 2419200) }).strict(),
  z.object({ type: z.literal("block_member_interaction") }).strict(),
]);
const actions = z.array(action).min(1).max(5);

function atLeastOne(fields: readonly string[]) {
  return (op: Record<string, unknown>) => fields.some((f) => op[f] !== undefined);
}

const CHANNEL_EDIT_FIELDS = ["name", "topic", "slowmodeSeconds", "nsfw", "bitrate", "userLimit", "defaultAutoArchiveMinutes", "defaultThreadSlowmodeSeconds", "type"] as const;
const ROLE_EDIT_FIELDS = ["name", "colors", "hoist", "mentionable", "unicodeEmoji", "permissionsAdd", "permissionsRemove"] as const;
const AUTOMOD_EDIT_FIELDS = [
  "name", "enabled", "keywordsAdd", "keywordsRemove", "regexAdd", "regexRemove", "allowAdd", "allowRemove", "actions",
  "exemptRolesAdd", "exemptRolesRemove", "exemptChannelsAdd", "exemptChannelsRemove",
] as const;
const SERVER_EDIT_FIELDS = [
  "verificationLevel", "explicitContentFilter", "defaultNotifications", "systemChannel", "systemChannelSuppress",
  "rulesChannel", "publicUpdatesChannel", "safetyAlertsChannel", "afkChannel", "afkTimeoutSeconds",
] as const;

type Schema<K extends OpKind> = z.ZodType<Extract<Op, { kind: K }>, z.ZodTypeDef, unknown>;

const SCHEMAS: { [K in OpKind]: Schema<K> } = {
  "channel.create": z
    .object({
      kind: z.literal("channel.create"),
      ref: refName.optional(),
      name: text(1, 100),
      type: channelType,
      parent: entity.optional(),
      topic: text(0, 1024).optional(),
      slowmodeSeconds: int(0, 21600).optional(),
      nsfw: z.boolean().optional(),
      overwrites: z.array(z.object({ target, flags }).strict()).max(100).optional(),
    })
    .strict(),
  "channel.edit": z
    .object({
      kind: z.literal("channel.edit"),
      channel: entity,
      name: text(1, 100).optional(),
      topic: text(0, 4096).optional(),
      slowmodeSeconds: int(0, 21600).optional(),
      nsfw: z.boolean().optional(),
      bitrate: int(8000, 384000).optional(),
      userLimit: int(0, 10000).optional(),
      defaultAutoArchiveMinutes: archive.optional(),
      defaultThreadSlowmodeSeconds: int(0, 21600).optional(),
      type: z.enum(["text", "announcement"]).optional(),
    })
    .strict()
    .refine(atLeastOne(CHANNEL_EDIT_FIELDS), { message: `must set at least one of ${CHANNEL_EDIT_FIELDS.join(", ")}` }),
  "channel.forumTags": z
    .object({
      kind: z.literal("channel.forumTags"),
      channel: entity,
      add: z.array(z.object({ name: text(1, 20), emoji: text(1, 100).optional(), moderated: z.boolean().optional() }).strict()).max(20).optional(),
      rename: z.array(z.object({ tagId: id, name: text(1, 20) }).strict()).max(20).optional(),
    })
    .strict()
    .refine((op) => !!op.add?.length || !!op.rename?.length, { message: "must set add or rename" }),
  "channel.move": z
    .object({
      kind: z.literal("channel.move"),
      channel: entity,
      parent: entity.nullable().optional(),
      after: entity.nullable().optional(),
      syncPermissions: z.boolean().optional(),
    })
    .strict(),
  "channel.sync": z.object({ kind: z.literal("channel.sync"), channel: entity }).strict(),
  "channel.clone": z.object({ kind: z.literal("channel.clone"), ref: refName.optional(), source: entity, name: text(1, 100).optional() }).strict(),
  "overwrite.set": z.object({ kind: z.literal("overwrite.set"), channel: entity, target, flags }).strict(),
  "overwrite.clear": z.object({ kind: z.literal("overwrite.clear"), channel: entity, target }).strict(),
  "channel.lock": z
    .object({ kind: z.literal("channel.lock"), channel: entity, unlock: z.boolean().optional(), allowRoles: z.array(entity).max(25).optional() })
    .strict(),
  "role.create": z
    .object({
      kind: z.literal("role.create"),
      ref: refName.optional(),
      name: text(1, 100),
      colors: colors.optional(),
      hoist: z.boolean().optional(),
      mentionable: z.boolean().optional(),
      permissions: z.array(perm).optional(),
      below: entity.optional(),
      above: entity.optional(),
    })
    .strict()
    .refine((op) => !(op.below && op.above), { message: "set at most one of below / above" }),
  "role.edit": z
    .object({
      kind: z.literal("role.edit"),
      role: entity,
      name: text(1, 100).optional(),
      colors: colors.optional(),
      hoist: z.boolean().optional(),
      mentionable: z.boolean().optional(),
      unicodeEmoji: text(1, 64).nullable().optional(),
      permissionsAdd: z.array(perm).optional(),
      permissionsRemove: z.array(perm).optional(),
    })
    .strict()
    .refine(atLeastOne(ROLE_EDIT_FIELDS), { message: `must set at least one of ${ROLE_EDIT_FIELDS.join(", ")}` }),
  "role.move": z
    .object({ kind: z.literal("role.move"), role: entity, below: entity.optional(), above: entity.optional() })
    .strict()
    .refine((op) => (op.below === undefined) !== (op.above === undefined), { message: "set exactly one of below / above" }),
  "automod.create": z
    .object({
      kind: z.literal("automod.create"),
      ref: refName.optional(),
      name: text(1, 100),
      trigger: z.enum(["keyword", "spam", "keyword_preset", "mention_spam", "member_profile"]),
      keywords: z.array(keyword).max(1000).optional(),
      regex: z.array(regex).max(10).optional(),
      allow: z.array(keyword).max(1000).optional(),
      presets: z
        .array(z.enum(["profanity", "sexual_content", "slurs"]))
        .max(3)
        .refine((p) => new Set(p).size === p.length, { message: "must not repeat a preset" })
        .optional(),
      mentionLimit: int(1, 50).optional(),
      actions,
      exemptRoles: z.array(entity).max(20).optional(),
      exemptChannels: z.array(entity).max(50).optional(),
      enabled: z.boolean().optional(),
    })
    .strict(),
  "automod.edit": z
    .object({
      kind: z.literal("automod.edit"),
      rule: entity,
      name: text(1, 100).optional(),
      enabled: z.boolean().optional(),
      keywordsAdd: z.array(keyword).max(1000).optional(),
      keywordsRemove: z.array(keyword).max(1000).optional(),
      regexAdd: z.array(regex).max(10).optional(),
      regexRemove: z.array(regex).max(10).optional(),
      allowAdd: z.array(keyword).max(1000).optional(),
      allowRemove: z.array(keyword).max(1000).optional(),
      actions: actions.optional(),
      exemptRolesAdd: z.array(entity).max(20).optional(),
      exemptRolesRemove: z.array(entity).max(20).optional(),
      exemptChannelsAdd: z.array(entity).max(50).optional(),
      exemptChannelsRemove: z.array(entity).max(50).optional(),
    })
    .strict()
    .refine(atLeastOne(AUTOMOD_EDIT_FIELDS), { message: `must set at least one of ${AUTOMOD_EDIT_FIELDS.join(", ")}` }),
  "server.edit": z
    .object({
      kind: z.literal("server.edit"),
      verificationLevel: z.enum(["none", "low", "medium", "high", "very_high"]).optional(),
      explicitContentFilter: z.enum(["disabled", "members_without_roles", "all_members"]).optional(),
      defaultNotifications: z.enum(["all_messages", "only_mentions"]).optional(),
      systemChannel: entity.nullable().optional(),
      systemChannelSuppress: z.array(z.enum(["join", "boost", "setup_tips", "join_replies"])).optional(),
      rulesChannel: entity.nullable().optional(),
      publicUpdatesChannel: entity.nullable().optional(),
      safetyAlertsChannel: entity.nullable().optional(),
      afkChannel: entity.nullable().optional(),
      afkTimeoutSeconds: z.union([z.literal(60), z.literal(300), z.literal(900), z.literal(1800), z.literal(3600)]).optional(),
    })
    .strict()
    .refine(atLeastOne(SERVER_EDIT_FIELDS), { message: `must set at least one of ${SERVER_EDIT_FIELDS.join(", ")}` }),
};

/** Fields that can be cleared. Top-level ones clear only via "none": a raw null means "not set",
 *  since some providers fill every property of a flat schema with null. Nested paths keep null. */
const NULLABLE: Partial<Record<OpKind, readonly string[]>> = {
  "channel.move": ["parent", "after"],
  "role.create": ["colors.secondary", "colors.tertiary"],
  "role.edit": ["unicodeEmoji", "colors.secondary", "colors.tertiary"],
  "server.edit": ["systemChannel", "rulesChannel", "publicUpdatesChannel", "safetyAlertsChannel", "afkChannel"],
};

/** String spelling of null for top-level nullable fields, for schemas that can't declare a null type. */
const NULL_WORD = "none";

const TOOL_BY_KIND = new Map<string, DraftTool>(
  (Object.entries(OP_KINDS_BY_TOOL) as [DraftTool, readonly OpKind[]][]).flatMap(([tool, kinds]) => kinds.map((k) => [k, tool] as const)),
);

function pathText(path: (string | number)[]): string {
  return path.map((p) => (typeof p === "number" ? `[${p}]` : `.${p}`)).join("");
}

function issueText(prefix: string, kind: OpKind, issue: z.ZodIssue): string[] {
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((k) => {
      const where = pathText([...issue.path, k]);
      if (issue.path.length > 0) return `${prefix}${where}: unknown field`;
      const owners = [...TOOL_BY_KIND.keys()].filter((other) => other !== kind && fieldsOf(other as OpKind).includes(k));
      return `${prefix}${where}: not a field of ${kind}${owners.length ? ` (used by ${owners.join(", ")})` : ""}`;
    });
  }
  if (issue.code === "invalid_union_discriminator") return [`${prefix}${pathText(issue.path)}: must be one of ${issue.options.join(", ")}`];
  return [`${prefix}${pathText(issue.path)}: ${issue.message}`];
}

function fieldsOf(kind: OpKind): string[] {
  let schema: z.ZodTypeAny = SCHEMAS[kind] as z.ZodTypeAny;
  while (schema instanceof z.ZodEffects) schema = schema.innerType();
  return schema instanceof z.ZodObject ? Object.keys(schema.shape) : [];
}

function stripNulls(value: unknown, keep: readonly string[], path: string): unknown {
  if (Array.isArray(value)) return value.map((v) => stripNulls(v, keep, path));
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const at = path ? `${path}.${k}` : k;
    if (v === undefined || (v === null && (!path || !keep.includes(at)))) continue;
    out[k] = !path && v === NULL_WORD && keep.includes(at) ? null : stripNulls(v, keep, at);
  }
  return out;
}

export function parseOps(tool: DraftTool, ops: unknown[]): { ok: true; ops: Op[] } | { ok: false; errors: string[] } {
  const allowed = OP_KINDS_BY_TOOL[tool] as readonly string[];
  const errors: string[] = [];
  const parsed: Op[] = [];
  for (const [i, raw] of ops.entries()) {
    const prefix = `ops[${i}]`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      errors.push(`${prefix}: must be an object`);
      continue;
    }
    const kind = (raw as { kind?: unknown }).kind;
    if (typeof kind !== "string" || !allowed.includes(kind)) {
      const owner = typeof kind === "string" ? TOOL_BY_KIND.get(kind) : undefined;
      errors.push(
        owner
          ? `${prefix}.kind: "${kind}" belongs to ${owner}, not ${tool}`
          : `${prefix}.kind: must be one of ${allowed.join(", ")}`,
      );
      continue;
    }
    const result = SCHEMAS[kind as OpKind].safeParse(stripNulls(raw, NULLABLE[kind as OpKind] ?? [], ""));
    if (result.success) parsed.push(result.data);
    else errors.push(...result.error.issues.flatMap((issue) => issueText(prefix, kind as OpKind, issue)));
  }
  return errors.length ? { ok: false, errors } : { ok: true, ops: parsed };
}

// ── Draft-level conflicts ───────────────────────────────────────────────────

export interface ConflictContext {
  /** @everyone's role id. */
  guildId: string;
  /** The channel's current category, from cached state; undefined when unknown. */
  parentOf(channelId: string): string | null | undefined;
}

interface OpFootprint {
  /** Targets this op writes; two ops sharing one drift against each other's snapshot. */
  keys: { key: string; what: string }[];
  /** Channels whose overwrites this op writes. */
  overwriteChannels: string[];
  /** Overwrites this op replaces wholesale: the synced channel and the category it copies from. */
  sync?: { channel: string; category?: string };
  /** A clone's source: its overwrites are compared against the pre-batch snapshot at apply. */
  cloneSource?: string;
}

function footprint(op: Op, ctx: ConflictContext): OpFootprint {
  const fp: OpFootprint = { keys: [], overwriteChannels: [] };
  const ow = (channel: string, targetId: string) => fp.keys.push({ key: `ow:${channel}:${targetId}`, what: `overwrite for ${targetId === ctx.guildId ? "@everyone" : targetId} in channel ${channel}` });
  switch (op.kind) {
    case "server.edit":
      fp.keys.push({ key: "server", what: "server settings" });
      break;
    case "channel.edit":
    case "channel.forumTags":
    case "channel.move":
    case "channel.sync":
      fp.keys.push({ key: `${op.kind}:${op.channel}`, what: `channel ${op.channel}` });
      if (op.kind === "channel.sync") {
        const category = ctx.parentOf(op.channel);
        fp.sync = { channel: op.channel, category: category ?? undefined };
      } else if (op.kind === "channel.move" && op.syncPermissions) {
        const category = op.parent === undefined ? ctx.parentOf(op.channel) : op.parent;
        fp.sync = { channel: op.channel, category: category ?? undefined };
      }
      break;
    case "channel.clone":
      fp.cloneSource = op.source;
      break;
    case "overwrite.set":
    case "overwrite.clear":
      ow(op.channel, op.target.id);
      fp.overwriteChannels.push(op.channel);
      break;
    case "channel.lock":
      ow(op.channel, ctx.guildId);
      for (const role of op.allowRoles ?? []) ow(op.channel, role);
      fp.overwriteChannels.push(op.channel);
      break;
    case "role.edit":
    case "role.move":
      fp.keys.push({ key: `${op.kind}:${op.role}`, what: `role ${op.role}` });
      break;
    case "automod.edit":
      fp.keys.push({ key: `automod.edit:${op.rule}`, what: `rule ${op.rule}` });
      break;
  }
  return fp;
}

function refTargetError(op: Op): string | null {
  switch (op.kind) {
    case "channel.edit":
    case "channel.forumTags":
    case "channel.move":
    case "channel.sync":
    case "overwrite.set":
    case "overwrite.clear":
    case "channel.lock":
      return isRef(op.channel) ? `${op.channel} is created in this draft; put these settings in its channel.create op instead` : null;
    case "channel.clone":
      return isRef(op.source) ? `${op.source} is created in this draft; create the copy with its own channel.create op instead` : null;
    case "role.edit":
    case "role.move":
      return isRef(op.role) ? `${op.role} is created in this draft; put these settings in its role.create op instead` : null;
    case "automod.edit":
      return isRef(op.rule) ? `${op.rule} is created in this draft; put these settings in its automod.create op instead` : null;
    default:
      return null;
  }
}

function isPositionedRoleOp(op: Op): boolean {
  return op.kind === "role.move" || (op.kind === "role.create" && (op.above !== undefined || op.below !== undefined));
}

function writesOverwritesOf(fp: OpFootprint, channel: string): boolean {
  return fp.overwriteChannels.includes(channel) || fp.sync?.channel === channel;
}

/** `later` comes after `earlier` in the draft. */
function pairConflict(later: OpFootprint, earlier: OpFootprint): string | null {
  if (later.cloneSource && writesOverwritesOf(earlier, later.cloneSource)) {
    return `the clone copies channel ${later.cloneSource}'s overwrites as they are now, so it can't follow a change to them; submit the clone as a separate request`;
  }
  if (later.cloneSource && earlier.keys.some((k) => k.key === `channel.edit:${later.cloneSource}`)) {
    return `the clone copies channel ${later.cloneSource}'s settings as they are now, so it can't follow an edit to them; submit the clone as a separate request`;
  }
  const a = later;
  const b = earlier;
  const shared = a.keys.find((k) => b.keys.some((o) => o.key === k.key));
  if (shared) return `both change the ${shared.what}; combine them into one op`;
  for (const [s, o] of [[a, b], [b, a]] as const) {
    if (!s.sync) continue;
    if (o.overwriteChannels.includes(s.sync.channel)) return `a sync replaces channel ${s.sync.channel}'s overwrites; submit the sync and the overwrite change as separate requests`;
    if (s.sync.category && o.overwriteChannels.includes(s.sync.category)) {
      return `a sync copies category ${s.sync.category}'s overwrites, which the other op changes; submit them as separate requests`;
    }
  }
  return null;
}

/** Errors for `incoming` ops (indexed within this call) against the draft and each other. */
export function draftConflicts(existing: readonly Op[], incoming: readonly Op[], ctx: ConflictContext): string[] {
  const errors: string[] = [];
  const all = [...existing, ...incoming];
  const prints = all.map((op) => footprint(op, ctx));
  for (const [j, op] of incoming.entries()) {
    const at = existing.length + j;
    const prefix = `ops[${j}] (${op.kind})`;
    const refErr = refTargetError(op);
    if (refErr) {
      errors.push(`${prefix}: ${refErr}`);
      continue;
    }
    for (let n = 0; n < at; n++) {
      const reason = pairConflict(prints[at]!, prints[n]!);
      if (reason) {
        errors.push(`${prefix}: conflicts with draft op #${n + 1} (${all[n]!.kind}): ${reason}`);
        break;
      }
    }
    if (isPositionedRoleOp(op)) {
      const other = all.slice(0, at).findIndex((o) => isPositionedRoleOp(o) && (o.kind === "role.move" || op.kind === "role.move"));
      if (other !== -1) {
        errors.push(
          `${prefix}: draft op #${other + 1} (${all[other]!.kind}) also positions a role; a draft with a role.move can't hold any other positioned role op, so submit them as separate requests`,
        );
      }
    }
  }
  return errors;
}

export type AddOpsResult = { added: number; total: number } | { error: string };

/** Validates `ops` and appends them to `draft` all-or-nothing. Synchronous so parallel tool calls keep call order. */
export function addOpsToDraft(draft: Op[], tool: DraftTool, ops: unknown, ctx: ConflictContext): AddOpsResult {
  if (!Array.isArray(ops) || ops.length === 0) return { error: "ops must be a non-empty array of op objects" };
  if (draft.length + ops.length > DRAFT_CAP) {
    return { error: `The draft holds at most ${DRAFT_CAP} ops (it has ${draft.length}, this call adds ${ops.length}). Submit what you have first, or split the plan.` };
  }
  const parsed = parseOps(tool, ops);
  if (!parsed.ok) return { error: `Nothing was added. Fix these and call ${tool} again:\n${parsed.errors.join("\n")}` };
  const conflicts = draftConflicts(draft, parsed.ops, ctx);
  if (conflicts.length) return { error: `Nothing was added:\n${conflicts.join("\n")}` };
  draft.push(...parsed.ops);
  return { added: parsed.ops.length, total: draft.length };
}
