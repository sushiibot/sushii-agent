import { PermissionFlagsBits, Routes, type Guild, type GuildMember, type Role } from "discord.js";
import {
  isRef,
  PERMISSION_FLAGS,
  REF_PREFIX,
  type PermissionFlag,
  type RoleColors,
  type RoleCreateOp,
  type RoleEditOp,
  type RoleMoveOp,
} from "../../../../core/tools/serverActions/ops.ts";
import {
  DriftError,
  PartialError,
  type ApplyContext,
  type ApplyOutcome,
  type DetailBlock,
  type OpHandler,
  type PrepareContext,
  type PreparedOp,
  type RequiredPermission,
  type ToggledPermissions,
  type Warning,
} from "../types.ts";

type Prepared = Omit<PreparedOp, "dependsOn">;
type PrepareResult = Prepared | { error: string };

const REQUIRED: RequiredPermission[] = [{ scope: { kind: "guild" }, permissions: ["ManageRoles"] }];

const HOLOGRAPHIC = { primary: 11_127_295, secondary: 16_759_788, tertiary: 16_761_760 };

// ── Permission wording ───────────────────────────────────────────────────────

const NAME_OVERRIDES: Partial<Record<PermissionFlag, string>> = {
  ManageGuild: "Manage Server",
  ViewGuildInsights: "View Server Insights",
  SendTTSMessages: "Send TTS Messages",
  UseVAD: "Use Voice Activity",
  ManageGuildExpressions: "Manage Expressions",
  CreateGuildExpressions: "Create Expressions",
  ModerateMembers: "Timeout Members",
  UseEmbeddedActivities: "Use Activities",
  MentionEveryone: "Mention Everyone",
  UseApplicationCommands: "Use Application Commands",
};

export function permissionName(flag: PermissionFlag): string {
  return NAME_OVERRIDES[flag] ?? flag.replace(/([a-z])([A-Z])/g, "$1 $2");
}

const ABILITY: Partial<Record<PermissionFlag, string>> = {
  Administrator: "do anything (Administrator)",
  ManageGuild: "change server settings",
  ManageRoles: "manage roles",
  ManageChannels: "manage channels",
  ManageWebhooks: "manage webhooks",
  ManageMessages: "delete messages",
  MentionEveryone: "ping everyone",
  KickMembers: "kick people",
  BanMembers: "ban people",
  ModerateMembers: "time people out",
  ViewAuditLog: "view the audit log",
  ViewChannel: "see channels",
  ManageNicknames: "change others' nicknames",
  ManageThreads: "manage threads",
  ManageEvents: "manage events",
};

function ability(flag: PermissionFlag): string {
  return ABILITY[flag] ?? permissionName(flag).toLowerCase();
}

const RISKY: Partial<Record<PermissionFlag, (role: string) => string>> = {
  Administrator: (r) => `Gives ${r} Administrator`,
  ManageGuild: (r) => `Lets ${r} change server settings`,
  ManageRoles: (r) => `Lets ${r} create and edit roles`,
  ManageChannels: (r) => `Lets ${r} create, edit and delete channels`,
  ManageWebhooks: (r) => `Lets ${r} manage webhooks`,
  ManageMessages: (r) => `Lets ${r} delete anyone's messages`,
  MentionEveryone: (r) => `Lets ${r} ping the whole server`,
  KickMembers: (r) => `Lets ${r} kick members`,
  BanMembers: (r) => `Lets ${r} ban members`,
  ModerateMembers: (r) => `Lets ${r} time out members`,
  ViewAuditLog: (r) => `Lets ${r} view the audit log`,
};

function riskyWarnings(granted: PermissionFlag[], roleLabel: string): Warning[] {
  return granted.flatMap((flag) => {
    const text = RISKY[flag];
    return text ? [{ kind: "risky_grant" as const, text: text(roleLabel) }] : [];
  });
}

function listJoin(items: string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function bitsOf(flags: readonly PermissionFlag[]): bigint {
  return flags.reduce((acc, f) => acc | PermissionFlagsBits[f], 0n);
}

function flagsOf(bits: bigint): PermissionFlag[] {
  return PERMISSION_FLAGS.filter((f) => (bits & PermissionFlagsBits[f]) !== 0n);
}

function permissionDiff(granted: PermissionFlag[], removed: PermissionFlag[]): DetailBlock | null {
  const lines = [...granted.map((f) => `+ ${permissionName(f)}`), ...removed.map((f) => `- ${permissionName(f)}`)];
  return lines.length ? { kind: "diff", title: "Permissions", lines } : null;
}

// ── Colors ───────────────────────────────────────────────────────────────────

interface ColorTriple {
  primary: number;
  secondary: number | null;
  tertiary: number | null;
}

function hex(n: number): string {
  return `#${n.toString(16).padStart(6, "0").toUpperCase()}`;
}

function formatColors(c: ColorTriple): string {
  return [c.primary, c.secondary, c.tertiary].filter((v): v is number => v !== null).map(hex).join(" / ");
}

function liveColors(role: Role): ColorTriple {
  return {
    primary: role.colors.primaryColor,
    secondary: role.colors.secondaryColor ?? null,
    tertiary: role.colors.tertiaryColor ?? null,
  };
}

function sameColors(a: ColorTriple, b: ColorTriple): boolean {
  return a.primary === b.primary && a.secondary === b.secondary && a.tertiary === b.tertiary;
}

function mergeColors(op: RoleColors, current: ColorTriple | null): ColorTriple {
  return {
    primary: op.primary,
    secondary: op.secondary !== undefined ? op.secondary : (current?.secondary ?? null),
    tertiary: op.tertiary !== undefined ? op.tertiary : (current?.tertiary ?? null),
  };
}


function colorProblem(guild: Guild, result: ColorTriple): string | null {
  for (const value of [result.primary, result.secondary, result.tertiary]) {
    if (value !== null && !(Number.isInteger(value) && value >= 0 && value <= 0xffffff)) {
      return `Role colors must be whole numbers from 0 to 0xFFFFFF; got ${value}.`;
    }
  }
  if ((result.secondary !== null || result.tertiary !== null) && !guild.features.includes("ENHANCED_ROLE_COLORS")) {
    return "This server can't use gradient or holographic role colors; set only `primary`, with `secondary: null` and `tertiary: null`.";
  }
  if (
    result.tertiary !== null &&
    (result.primary !== HOLOGRAPHIC.primary || result.secondary !== HOLOGRAPHIC.secondary || result.tertiary !== HOLOGRAPHIC.tertiary)
  ) {
    return `Holographic role colors are fixed (${hex(HOLOGRAPHIC.primary)} / ${hex(HOLOGRAPHIC.secondary)} / ${hex(HOLOGRAPHIC.tertiary)}). To use another color, set \`tertiary: null\`.`;
  }
  return null;
}

function colorsBody(c: ColorTriple) {
  return { primaryColor: c.primary, secondaryColor: c.secondary, tertiaryColor: c.tertiary };
}

function createColorsBody(c: ColorTriple) {
  return {
    primaryColor: c.primary,
    ...(c.secondary !== null ? { secondaryColor: c.secondary } : {}),
    ...(c.tertiary !== null ? { tertiaryColor: c.tertiary } : {}),
  };
}

// ── Hierarchy and positions ──────────────────────────────────────────────────

interface Positioned {
  id: string;
  rawPosition: number;
}

/** Bottom → top, the way Discord orders roles: position, then the lower id ranks higher. */
export function sortRoles<T extends Positioned>(roles: Iterable<T>): T[] {
  return [...roles].sort((a, b) => {
    if (a.rawPosition !== b.rawPosition) return a.rawPosition - b.rawPosition;
    const ia = BigInt(a.id);
    const ib = BigInt(b.id);
    return ia === ib ? 0 : ia > ib ? -1 : 1;
  });
}

/** New bottom → top order with `movedId` placed directly below/above `anchorId`. */
export function placeRole<T extends Positioned>(sorted: readonly T[], moved: T, anchorId: string, where: "below" | "above"): T[] {
  const order = sorted.filter((r) => r.id !== moved.id);
  const anchorIndex = order.findIndex((r) => r.id === anchorId);
  if (anchorIndex < 0) throw new Error(`anchor role ${anchorId} not found`);
  order.splice(where === "below" ? anchorIndex : anchorIndex + 1, 0, moved);
  return order;
}

function sameOrder(a: readonly Positioned[], b: readonly Positioned[]): boolean {
  return a.length === b.length && a.every((r, i) => r.id === b[i].id);
}

/** Fewest distinct positions for `roles` (bottom → top): a role shares the position of the one below
 *  it when its id is smaller, since Discord ranks the smaller id higher within a tie. */
function packedPositions(roles: readonly Positioned[]): number[] {
  const out: number[] = [];
  roles.forEach((r, i) => out.push(i === 0 ? 1 : BigInt(r.id) < BigInt(roles[i - 1].id) ? out[i - 1] : out[i - 1] + 1));
  return out;
}

/**
 * Body for PATCH /guilds/{id}/roles that realises `order`. Only roles below the bot's top role are
 * renumbered: densely from 1 when that fits under the bot's rawPosition, otherwise packed with ties.
 * Nothing at or above the bot is sent and roles already at their target are left out. Null when even
 * the packed order doesn't fit below the bot.
 */
export function positionsBody(order: readonly Positioned[], botTop: Positioned, everyoneId: string): { id: string; position: number }[] | null {
  const topIndex = order.findIndex((r) => r.id === botTop.id);
  if (topIndex < 0 || botTop.id === everyoneId) return null;
  const below = order.slice(0, topIndex).filter((r) => r.id !== everyoneId);
  const positions = below.length < botTop.rawPosition ? below.map((_, i) => i + 1) : packedPositions(below);
  if (positions.length && positions[positions.length - 1] >= botTop.rawPosition) return null;
  return below.flatMap((r, i) => (r.rawPosition === positions[i] ? [] : [{ id: r.id, position: positions[i] }]));
}

function maxRoleId(sorted: readonly Positioned[]): bigint {
  return sorted.reduce((max, r) => (BigInt(r.id) > max ? BigInt(r.id) : max), 0n);
}

/**
 * Whether `placed` can sit `where` a role this batch creates first, wherever that role lands. Slots the
 * new role couldn't be placed in itself are skipped, except the bottom one, where it lands unanchored.
 * Omit `placed` for another new role.
 */
function fitsBesideNewRole(sorted: readonly Positioned[], placed: Positioned | null, where: "below" | "above", top: Positioned, everyoneId: string): boolean {
  const max = maxRoleId(sorted);
  const ref: Positioned = { id: (max + 1n).toString(), rawPosition: 1 };
  const moved = placed ?? { id: (max + 2n).toString(), rawPosition: 1 };
  const hi = sorted.findIndex((r) => r.id === top.id);
  if (hi < 0) return false;
  const lo = sorted.findIndex((r) => r.id === everyoneId) + 1;
  for (let i = lo; i <= hi; i++) {
    const withRef = [...sorted.slice(0, i), ref, ...sorted.slice(i)];
    if (i > lo && !positionsBody(withRef, top, everyoneId)) continue;
    if (!positionsBody(placeRole(withRef, moved, ref.id, where), top, everyoneId)) return false;
  }
  return true;
}

const TANGLED =
  "Role positions below my highest role are tied or compressed, so I can't reorder them safely. Drag any role in Server Settings → Roles once to reset the order, then try again.";

function topRole<T extends Positioned>(guild: Guild, me: GuildMember, sorted: readonly T[]): T {
  const held = new Set<string>([guild.id, ...me.roles.cache.keys()]);
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (held.has(sorted[i].id)) return sorted[i];
  }
  return sorted[0];
}

function botProblem(
  guild: Guild,
  me: GuildMember,
  sorted: readonly Positioned[],
  roleIds: readonly string[],
  toggled: readonly PermissionFlag[],
  label: (id: string) => string,
): string | null {
  if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) return "I need **Manage Roles** to change roles.";
  const missing = toggled.filter((f) => !me.permissions.has(PermissionFlagsBits[f]));
  if (missing.length) return `I can only add or remove permissions I have myself; I'm missing ${missing.map(permissionName).join(", ")}.`;
  const rank = new Map(sorted.map((r, i) => [r.id, i]));
  const botTop = rank.get(topRole(guild, me, sorted).id) ?? 0;
  for (const id of roleIds) {
    const r = rank.get(id);
    if (r === undefined) return `Role ${label(id)} no longer exists.`;
    if (r >= botTop) return `My highest role must be above ${label(id)}.`;
  }
  return null;
}

function placementText(order: readonly Positioned[], id: string, label: (id: string) => string): string {
  const i = order.findIndex((r) => r.id === id);
  const parts: string[] = [];
  if (i + 1 < order.length) parts.push(`below ${label(order[i + 1].id)}`);
  if (i > 0) parts.push(`above ${label(order[i - 1].id)}`);
  return parts.join(" · ");
}

/** A contiguous slice of the role order (bottom → top) at propose time. Roles with an id above
 *  `maxId` were created after the snapshot (snowflakes grow with time) and are ignored at apply. */
interface OrderWindow {
  ids: string[];
  maxId: string;
}

/** The slice of `sorted` spanning every id in `ids`; `ids` must all be present. */
function orderWindow(sorted: readonly Positioned[], ids: readonly string[]): OrderWindow {
  const indexes = ids.map((id) => sorted.findIndex((r) => r.id === id));
  return { ids: sorted.slice(Math.min(...indexes), Math.max(...indexes) + 1).map((r) => r.id), maxId: maxRoleId(sorted).toString() };
}

/** True if a role that existed at snapshot time moved into, out of or within the window. */
function windowDrifted(window: OrderWindow, sorted: readonly Positioned[]): boolean {
  const maxId = BigInt(window.maxId);
  const live = sorted.filter((r) => BigInt(r.id) <= maxId).map((r) => r.id);
  const liveSet = new Set(live);
  const expected = window.ids.filter((id) => liveSet.has(id));
  // Fewer than two surviving reference roles can't show a move, so treat that as drift.
  if (expected.length < Math.min(2, window.ids.length)) return true;
  if (!expected.length) return false;
  const known = new Set(expected);
  const at = live.flatMap((id, i) => (known.has(id) ? [i] : []));
  const slice = live.slice(at[0], at[at.length - 1] + 1);
  return slice.length !== expected.length || slice.some((id, i) => id !== expected[i]);
}

/** The role a new placement will sit against on the far side from the anchor, if any. */
function insertionNeighbour(order: readonly Positioned[], anchorId: string, where: "below" | "above"): string | null {
  const i = order.findIndex((r) => r.id === anchorId);
  return order[where === "below" ? i - 1 : i + 1]?.id ?? null;
}

interface LiveRoles {
  sorted: Role[];
  byId: Map<string, Role>;
}

// `guild.roles.fetch()` adds to the cache but never prunes deleted roles, so only its result is trusted.
async function liveRoles(guild: Guild): Promise<LiveRoles> {
  const fetched = await guild.roles.fetch();
  const sorted = sortRoles(fetched.values());
  return { sorted, byId: new Map(sorted.map((r) => [r.id, r])) };
}

function anchorOf(op: { below?: string; above?: string }): { ref: string; where: "below" | "above" } | null {
  if (op.below !== undefined) return { ref: op.below, where: "below" };
  if (op.above !== undefined) return { ref: op.above, where: "above" };
  return null;
}

function anchorProblem(ctx: PrepareContext, roles: LiveRoles, ref: string, where: "below" | "above"): string | null {
  if (isRef(ref)) {
    const info = ctx.refs.get(ref.slice(REF_PREFIX.length));
    if (!info) return `Unknown reference ${ref}.`;
    if (info.entity !== "role") return `${ref} is not a role.`;
    return null;
  }
  if (!roles.byId.has(ref)) return `Role ${ref} doesn't exist.`;
  if (where === "below" && ref === ctx.guild.id) return "Nothing can go below @everyone.";
  return null;
}

function targetRole(roles: LiveRoles, ref: string): Role | { error: string } {
  if (isRef(ref)) return { error: "Edit or place a role created in this batch in its `role.create` op instead." };
  return roles.byId.get(ref) ?? { error: `Role ${ref} doesn't exist.` };
}

function mention(id: string): string {
  return `<@&${id}>`;
}

// ── role.edit ────────────────────────────────────────────────────────────────

type RoleLookup = { get(id: string): { permissions: { bitfield: bigint } } | undefined };

export const ROLE_LOCKOUT_ERROR = "This would remove the bot's ability to manage roles. Keep Manage Roles on one of the bot's roles, or grant it through another role first.";

/** The bot's guild permissions come from its roles, so removing Manage Roles (or Administrator) from them can lock it out. */
export function roleEditLockoutError(guild: Guild, me: GuildMember, roles: RoleLookup, ops: readonly RoleEditOp[]): string | null {
  if (guild.ownerId === me.id) return null;
  const held = new Set<string>([guild.id, ...(me.roles?.cache?.keys() ?? [])]);
  if (!ops.some((op) => held.has(op.role) && op.permissionsRemove?.length)) return null;
  const after = new Map<string, bigint>();
  for (const id of held) after.set(id, roles.get(id)?.permissions.bitfield ?? 0n);
  const canManage = (bits: bigint) => (bits & (PermissionFlagsBits.Administrator | PermissionFlagsBits.ManageRoles)) !== 0n;
  const total = () => {
    let t = 0n;
    for (const bits of after.values()) t |= bits;
    return t;
  };
  if (!canManage(total())) return null;
  // Ops apply in order, so the bot must keep the permission after every step, not just at the end.
  for (const op of ops) {
    const bits = after.get(op.role);
    if (bits === undefined) continue;
    after.set(op.role, (bits | bitsOf(op.permissionsAdd ?? [])) & ~bitsOf(op.permissionsRemove ?? []));
    if (!canManage(total())) return ROLE_LOCKOUT_ERROR;
  }
  return null;
}

interface EditSnapshot {
  roleId: string;
  permissions?: Partial<Record<PermissionFlag, boolean>>;
  name?: string;
  colors?: ColorTriple;
  hoist?: boolean;
  mentionable?: boolean;
  unicodeEmoji?: string | null;
}

function editChanges(op: RoleEditOp, role: Role) {
  const before = role.permissions.bitfield;
  const after = (before | bitsOf(op.permissionsAdd ?? [])) & ~bitsOf(op.permissionsRemove ?? []);
  const toggled = before ^ after;
  return {
    before,
    after,
    granted: flagsOf(toggled & after),
    removed: flagsOf(toggled & before),
    toggled: flagsOf(toggled),
  };
}

async function prepareEdit(ctx: PrepareContext, op: RoleEditOp, index: number): Promise<PrepareResult> {
  const { guild, me } = ctx;
  const roles = await liveRoles(guild);
  const role = targetRole(roles, op.role);
  if ("error" in role) return role;
  if (role.managed) return { error: `${ctx.label(role.id, "role")} is managed by an integration and can't be edited.` };
  const isEveryone = role.id === guild.id;
  if (
    isEveryone &&
    (op.name !== undefined || op.colors !== undefined || op.hoist !== undefined || op.mentionable !== undefined || op.unicodeEmoji !== undefined)
  ) {
    return { error: "Only @everyone's permissions can be changed." };
  }
  const removing = new Set(op.permissionsRemove ?? []);
  const both = (op.permissionsAdd ?? []).filter((f) => removing.has(f));
  if (both.length) return { error: `${both.map(permissionName).join(", ")} can't be in both \`permissionsAdd\` and \`permissionsRemove\`.` };

  const label = ctx.label(role.id, "role");
  const perms = editChanges(op, role);
  const current = liveColors(role);
  const colors = op.colors ? mergeColors(op.colors, current) : null;
  if (colors) {
    const problem = colorProblem(guild, colors);
    if (problem) return { error: problem };
  }
  const bot = botProblem(guild, me, roles.sorted, [role.id], perms.toggled, (id) => ctx.label(id, "role"));
  if (bot) return { error: bot };

  const touched = [...(op.permissionsAdd ?? []), ...(op.permissionsRemove ?? [])];
  const snapshot: EditSnapshot = { roleId: role.id };
  if (touched.length) {
    snapshot.permissions = Object.fromEntries(touched.map((f) => [f, (perms.before & PermissionFlagsBits[f]) !== 0n]));
  }

  const parts: string[] = [];
  const detail: DetailBlock[] = [];
  if (op.name !== undefined && op.name !== role.name) {
    snapshot.name = role.name;
    parts.push(`renamed to **${op.name}**`);
    detail.push({ kind: "text", text: `Name **${role.name}** → **${op.name}**` });
  }
  if (perms.granted.length) parts.push(`can ${listJoin(perms.granted.map(ability))}`);
  if (perms.removed.length) parts.push(`can no longer ${listJoin(perms.removed.map(ability))}`);
  const diff = permissionDiff(perms.granted, perms.removed);
  if (diff) detail.push(diff);
  if (colors && !sameColors(colors, current)) {
    snapshot.colors = current;
    parts.push(`color ${formatColors(colors)}`);
    detail.push({ kind: "text", text: `Color ${formatColors(current)} → ${formatColors(colors)}` });
  }
  if (op.hoist !== undefined && op.hoist !== role.hoist) {
    snapshot.hoist = role.hoist;
    parts.push(op.hoist ? "shown separately in the member list" : "no longer shown separately");
    detail.push({ kind: "text", text: `Show separately: ${role.hoist ? "on" : "off"} → ${op.hoist ? "on" : "off"}` });
  }
  if (op.mentionable !== undefined && op.mentionable !== role.mentionable) {
    snapshot.mentionable = role.mentionable;
    parts.push(op.mentionable ? "anyone can mention it" : "no longer mentionable");
    detail.push({ kind: "text", text: `Mentionable: ${role.mentionable ? "on" : "off"} → ${op.mentionable ? "on" : "off"}` });
  }
  if (op.unicodeEmoji !== undefined && op.unicodeEmoji !== role.unicodeEmoji) {
    snapshot.unicodeEmoji = role.unicodeEmoji;
    parts.push(op.unicodeEmoji ? `icon ${op.unicodeEmoji}` : "icon removed");
    detail.push({ kind: "text", text: `Icon ${role.unicodeEmoji ?? "none"} → ${op.unicodeEmoji ?? "none"}` });
  }

  const warnings: Warning[] = riskyWarnings(perms.granted, label);
  if (isEveryone && perms.toggled.length) {
    warnings.push({ kind: "everyone_changed", text: "Changes what everyone in the server can do" });
  }
  if (!parts.length) warnings.push({ kind: "no_effect", text: `${label} already looks like this; nothing would change` });

  const toggled: ToggledPermissions[] = perms.toggled.length ? [{ scope: { kind: "guild" }, bits: perms.toggled }] : [];
  return {
    index,
    op,
    summary: `**Edit ${label}**: ${parts.length ? parts.join("; ") : "no changes"}`,
    detail,
    required: REQUIRED,
    toggled,
    hierarchy: { roleIds: [role.id] },
    warnings,
    snapshot,
  };
}

async function applyEdit(ctx: ApplyContext, prepared: PreparedOp): Promise<ApplyOutcome> {
  const op = prepared.op as RoleEditOp;
  const snap = prepared.snapshot as EditSnapshot;
  const { guild, me } = ctx;
  const roles = await liveRoles(guild);
  const role = roles.byId.get(snap.roleId);
  if (!role) throw new DriftError(`${mention(snap.roleId)} was deleted`);
  if (role.managed) throw new DriftError(`${mention(role.id)} is now managed by an integration`);

  for (const [flag, had] of Object.entries(snap.permissions ?? {}) as [PermissionFlag, boolean][]) {
    if (role.permissions.has(PermissionFlagsBits[flag], false) !== had) {
      throw new DriftError(`${permissionName(flag)} on ${mention(role.id)} changed since this was proposed`);
    }
  }
  if (snap.name !== undefined && role.name !== snap.name) throw new DriftError(`${mention(role.id)} was renamed since this was proposed`);
  if (snap.colors && !sameColors(liveColors(role), snap.colors)) throw new DriftError(`${mention(role.id)}'s color changed since this was proposed`);
  if (snap.hoist !== undefined && role.hoist !== snap.hoist) throw new DriftError(`${mention(role.id)}'s display setting changed since this was proposed`);
  if (snap.mentionable !== undefined && role.mentionable !== snap.mentionable) {
    throw new DriftError(`${mention(role.id)}'s mentionable setting changed since this was proposed`);
  }
  if (snap.unicodeEmoji !== undefined && role.unicodeEmoji !== snap.unicodeEmoji) throw new DriftError(`${mention(role.id)}'s icon changed since this was proposed`);

  const perms = editChanges(op, role);
  const bot = botProblem(guild, me, roles.sorted, [role.id], perms.toggled, mention) ?? roleEditLockoutError(guild, me, roles.byId, [op]);
  if (bot) throw new Error(bot);

  const changes = {
    ...(snap.name !== undefined ? { name: op.name } : {}),
    ...(snap.colors && op.colors ? { colors: colorsBody(mergeColors(op.colors, liveColors(role))) } : {}),
    ...(snap.hoist !== undefined ? { hoist: op.hoist } : {}),
    ...(snap.mentionable !== undefined ? { mentionable: op.mentionable } : {}),
    ...(snap.unicodeEmoji !== undefined ? { unicodeEmoji: op.unicodeEmoji } : {}),
    ...(perms.toggled.length ? { permissions: perms.after } : {}),
  };
  if (!Object.keys(changes).length) return { note: "already up to date" };
  await guild.roles.edit(role.id, { ...changes, reason: ctx.reason });
  return {};
}

// ── role.move ────────────────────────────────────────────────────────────────

interface MoveSnapshot {
  roleId: string;
  /** The moved role, the anchor and the anchor's insertion-side neighbour; for a `$ref` anchor, the moved role and its neighbours. */
  window: OrderWindow;
}

async function prepareMove(ctx: PrepareContext, op: RoleMoveOp, index: number): Promise<PrepareResult> {
  const { guild, me } = ctx;
  const roles = await liveRoles(guild);
  const { sorted } = roles;
  const anchor = anchorOf(op);
  if (!anchor || (op.below !== undefined && op.above !== undefined)) return { error: "Give exactly one of `below` or `above`." };
  const role = targetRole(roles, op.role);
  if ("error" in role) return role;
  if (role.id === guild.id) return { error: "@everyone can't be moved." };
  if (role.managed) return { error: `${ctx.label(role.id, "role")} is managed by an integration and can't be moved.` };
  if (anchor.ref === role.id) return { error: "A role can't be placed relative to itself." };
  const anchorErr = anchorProblem(ctx, roles, anchor.ref, anchor.where);
  if (anchorErr) return { error: anchorErr };

  const anchorIsRef = isRef(anchor.ref);
  const hierarchy = anchorIsRef ? [role.id] : [role.id, anchor.ref];
  const bot = botProblem(guild, me, sorted, hierarchy, [], (id) => ctx.label(id, "role"));
  if (bot) return { error: bot };

  const label = ctx.label(role.id, "role");
  const anchorLabel = ctx.label(anchor.ref, "role");
  const detail: DetailBlock[] = [];
  const warnings: Warning[] = [];
  const top = topRole(guild, me, sorted);
  let window: OrderWindow;
  if (!anchorIsRef) {
    const order = placeRole(sorted, role, anchor.ref, anchor.where);
    if (!sameOrder(order, sorted) && !positionsBody(order, top, guild.id)) return { error: TANGLED };
    detail.push({ kind: "text", text: `Now: ${placementText(sorted, role.id, (id) => ctx.label(id, "role"))}` });
    detail.push({ kind: "text", text: `After: ${placementText(order, role.id, (id) => ctx.label(id, "role"))}` });
    if (sameOrder(order, sorted)) warnings.push({ kind: "no_effect", text: `${label} is already there; nothing would change` });
    const neighbour = insertionNeighbour(sorted.filter((r) => r.id !== role.id), anchor.ref, anchor.where);
    window = orderWindow(sorted, [role.id, anchor.ref, ...(neighbour ? [neighbour] : [])]);
  } else {
    if (!fitsBesideNewRole(sorted, role, anchor.where, top, guild.id)) return { error: TANGLED };
    detail.push({ kind: "text", text: `After: ${anchor.where} ${anchorLabel}` });
    const i = sorted.findIndex((r) => r.id === role.id);
    window = orderWindow(sorted, [sorted[Math.max(i - 1, 0)].id, role.id, sorted[Math.min(i + 1, sorted.length - 1)].id]);
  }

  return {
    index,
    op,
    summary: `**Move ${label}** ${anchor.where} ${anchorLabel}`,
    detail,
    required: REQUIRED,
    toggled: [],
    hierarchy: { roleIds: hierarchy },
    warnings,
    snapshot: { roleId: role.id, window } satisfies MoveSnapshot,
  };
}

/** PATCHes the role order so `roleId` sits directly below/above `anchorId`; false when it already does. */
async function placeAndPatch(ctx: ApplyContext, roles: LiveRoles, roleId: string, anchorId: string, where: "below" | "above"): Promise<boolean> {
  const { guild, me } = ctx;
  const role = roles.byId.get(roleId);
  if (!role) throw new Error(`${mention(roleId)} no longer exists`);
  const order = placeRole(roles.sorted, role, anchorId, where);
  if (sameOrder(order, roles.sorted)) return false;
  const body = positionsBody(order, topRole(guild, me, roles.sorted), guild.id);
  if (!body) throw new Error(TANGLED);
  await guild.client.rest.patch(Routes.guildRoles(guild.id), { body, reason: ctx.reason });
  return true;
}

async function applyMove(ctx: ApplyContext, prepared: PreparedOp): Promise<ApplyOutcome> {
  const op = prepared.op as RoleMoveOp;
  const snap = prepared.snapshot as MoveSnapshot;
  const { guild, me } = ctx;
  const anchor = anchorOf(op);
  if (!anchor) throw new Error("role.move has no anchor");
  const anchorId = ctx.resolve(anchor.ref);
  const roles = await liveRoles(guild);
  const role = roles.byId.get(snap.roleId);
  if (!role) throw new DriftError(`${mention(snap.roleId)} was deleted`);
  if (role.managed) throw new DriftError(`${mention(role.id)} is now managed by an integration`);
  if (!roles.byId.has(anchorId)) throw new DriftError(`${mention(anchorId)} was deleted`);
  if (windowDrifted(snap.window, roles.sorted)) {
    throw new DriftError(`Role order around ${mention(role.id)} changed since this was proposed`);
  }
  const bot = botProblem(guild, me, roles.sorted, [role.id, anchorId], [], mention);
  if (bot) throw new Error(bot);

  return (await placeAndPatch(ctx, roles, role.id, anchorId, anchor.where)) ? {} : { note: "already in place" };
}

// ── role.create ──────────────────────────────────────────────────────────────

interface CreateSnapshot {
  /** The anchor and its neighbour on the insertion side; null without an existing-role anchor. */
  window: OrderWindow | null;
}

async function prepareCreate(ctx: PrepareContext, op: RoleCreateOp, index: number): Promise<PrepareResult> {
  const { guild, me } = ctx;
  const roles = await liveRoles(guild);
  const { sorted } = roles;
  if (op.below !== undefined && op.above !== undefined) return { error: "Give at most one of `below` or `above`." };
  const anchor = anchorOf(op);
  if (anchor) {
    const anchorErr = anchorProblem(ctx, roles, anchor.ref, anchor.where);
    if (anchorErr) return { error: anchorErr };
  }
  const colors = op.colors ? mergeColors(op.colors, null) : null;
  if (colors) {
    const problem = colorProblem(guild, colors);
    if (problem) return { error: problem };
  }
  const granted = flagsOf(bitsOf(op.permissions ?? []));
  const anchorId = anchor && !isRef(anchor.ref) ? anchor.ref : null;
  // A `$ref` anchor doesn't exist yet; @everyone is the only bound that can be checked now.
  const hierarchy = anchorId ? [anchorId] : anchor ? [guild.id] : [];
  const bot = botProblem(guild, me, sorted, hierarchy, granted, (id) => ctx.label(id, "role"));
  if (bot) return { error: bot };

  const label = `@${op.name}`;
  const detail: DetailBlock[] = [];
  const diff = permissionDiff(granted, []);
  if (diff) detail.push(diff);
  if (colors) detail.push({ kind: "text", text: `Color ${formatColors(colors)}` });
  const flags = [op.hoist && "shown separately", op.mentionable && "mentionable"].filter((s): s is string => Boolean(s));
  if (flags.length) detail.push({ kind: "text", text: flags.join(" · ") });
  let window: OrderWindow | null = null;
  const top = topRole(guild, me, sorted);
  if (anchor && anchorId) {
    // A new role's id is above every existing one. Assume create shifts nothing; a shift only adds room under the bot.
    const virtual: Positioned = { id: (maxRoleId(sorted) + 1n).toString(), rawPosition: 1 };
    const order = placeRole([...sorted, virtual], virtual, anchorId, anchor.where);
    if (!positionsBody(order, top, guild.id)) return { error: TANGLED };
    detail.push({ kind: "text", text: `Placed ${placementText(order, virtual.id, (id) => ctx.label(id, "role"))}` });
    const neighbour = insertionNeighbour(sorted, anchorId, anchor.where);
    window = orderWindow(sorted, [anchorId, ...(neighbour ? [neighbour] : [])]);
  } else if (anchor) {
    if (!fitsBesideNewRole(sorted, null, anchor.where, top, guild.id)) return { error: TANGLED };
    detail.push({ kind: "text", text: `Placed ${anchor.where} ${ctx.label(anchor.ref, "role")}` });
  } else {
    detail.push({ kind: "text", text: `Placed above ${ctx.label(guild.id, "role")}` });
  }

  return {
    index,
    op,
    summary: `**Create role** ${label}${granted.length ? `: can ${listJoin(granted.map(ability))}` : ""}`,
    detail,
    required: REQUIRED,
    toggled: granted.length ? [{ scope: { kind: "guild" }, bits: granted }] : [],
    ...(hierarchy.length ? { hierarchy: { roleIds: hierarchy } } : {}),
    warnings: riskyWarnings(granted, `**${label}**`),
    snapshot: { window } satisfies CreateSnapshot,
  };
}

async function applyCreate(ctx: ApplyContext, prepared: PreparedOp): Promise<ApplyOutcome> {
  const op = prepared.op as RoleCreateOp;
  const snap = prepared.snapshot as CreateSnapshot;
  const { guild, me } = ctx;
  const anchor = anchorOf(op);
  const anchorId = anchor ? ctx.resolve(anchor.ref) : null;
  const roles = await liveRoles(guild);
  if (anchorId && !roles.byId.has(anchorId)) throw new DriftError(`${mention(anchorId)} was deleted`);
  if (snap.window && windowDrifted(snap.window, roles.sorted)) {
    throw new DriftError(`Role order around ${mention(anchorId ?? guild.id)} changed since this was proposed`);
  }
  const granted = flagsOf(bitsOf(op.permissions ?? []));
  const hierarchy = anchorId ? [anchorId] : [];
  const bot = botProblem(guild, me, roles.sorted, hierarchy, granted, mention);
  if (bot) throw new Error(bot);

  const created = await guild.roles.create({
    name: op.name,
    ...(op.colors ? { colors: createColorsBody(mergeColors(op.colors, null)) } : {}),
    ...(op.hoist !== undefined ? { hoist: op.hoist } : {}),
    ...(op.mentionable !== undefined ? { mentionable: op.mentionable } : {}),
    permissions: bitsOf(granted),
    reason: ctx.reason,
  });
  if (!anchor || !anchorId) return { createdId: created.id };

  // The create response doesn't shift the cached positions of other roles, so place from a fresh fetch.
  // A placement failure leaves the op partial, so later ops that reference this role are skipped.
  try {
    await placeAndPatch(ctx, await liveRoles(guild), created.id, anchorId, anchor.where);
  } catch (err) {
    throw new PartialError(
      `created ${mention(created.id)} but couldn't place it ${anchor.where} ${mention(anchorId)}: ${err instanceof Error ? err.message : String(err)}`,
      created.id,
    );
  }
  return { createdId: created.id };
}

// ── Handlers ─────────────────────────────────────────────────────────────────

export const roleHandlers: OpHandler[] = [
  { kinds: ["role.create"], prepare: (ctx, op, index) => prepareCreate(ctx, op as RoleCreateOp, index), apply: applyCreate },
  { kinds: ["role.edit"], prepare: (ctx, op, index) => prepareEdit(ctx, op as RoleEditOp, index), apply: applyEdit },
  { kinds: ["role.move"], prepare: (ctx, op, index) => prepareMove(ctx, op as RoleMoveOp, index), apply: applyMove },
];
