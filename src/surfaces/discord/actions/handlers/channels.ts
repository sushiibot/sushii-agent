import {
  ChannelType,
  OverwriteType,
  PermissionFlagsBits,
  Routes,
  type Guild,
  type GuildMember,
  type NonThreadGuildBasedChannel,
} from "discord.js";
import {
  isRef,
  PERMISSION_FLAGS,
  REF_PREFIX,
  type ChannelCloneOp,
  type ChannelCreateOp,
  type ChannelEditOp,
  type ChannelForumTagsOp,
  type ChannelLockOp,
  type ChannelMoveOp,
  type ChannelSyncOp,
  type CreatableChannelType,
  type EntityRef,
  type OverwriteClearOp,
  type OverwriteSetOp,
  type OverwriteSetting,
  type OverwriteTarget,
  type PermissionFlag,
} from "../../../../core/tools/serverActions/ops.ts";
import {
  DriftError,
  PartialError,
  type ApplyContext,
  type DetailBlock,
  type OpHandler,
  type PermissionScope,
  type PrepareContext,
  type PreparedOp,
  type RequiredPermission,
  type ToggledPermissions,
  type Warning,
} from "../types.ts";
import {
  applyFlags,
  bitsToFlags,
  changedTargets,
  everyoneCanView,
  flagBit,
  humanizeFlag,
  isEmpty,
  memberPermissionsWith,
  NO_BITS,
  overwriteDiffLines,
  overwriteMapOf,
  riskyGrants,
  sameBits,
  sameOverwriteMaps,
  settingOf,
  toBits,
  toggledBetween,
  toggledBits,
  toState,
  type Bits,
  type OverwriteMap,
  type OverwriteState,
} from "./overwriteDiff.ts";
import { fence, hasControlChars, md } from "./text.ts";

type Channel = NonThreadGuildBasedChannel;
type Prepared = Omit<PreparedOp, "dependsOn">;
type PrepareResult = Prepared | { error: string };

const LOCK_FLAGS: readonly PermissionFlag[] = [
  "SendMessages", "SendMessagesInThreads", "CreatePublicThreads", "CreatePrivateThreads", "AddReactions",
];

const TEXT_SORT = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia];
const VOICE_SORT = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];

const CREATE_TYPES: Record<CreatableChannelType, ChannelType> = {
  text: ChannelType.GuildText,
  voice: ChannelType.GuildVoice,
  category: ChannelType.GuildCategory,
  announcement: ChannelType.GuildAnnouncement,
  forum: ChannelType.GuildForum,
  stage: ChannelType.GuildStageVoice,
};

const BIT = PermissionFlagsBits;

// ── Small helpers ───────────────────────────────────────────────────────────

function fail(error: string): { error: string } {
  return { error };
}

function refName(ref: string): string {
  return ref.slice(REF_PREFIX.length);
}

function guildScope(): PermissionScope {
  return { kind: "guild" };
}

function channelScope(channelId: string): PermissionScope {
  return { kind: "channel", channelId };
}

function prop<T>(ch: Channel, key: string): T | undefined {
  return (ch as unknown as Record<string, T | undefined>)[key];
}

function isThreadLike(ch: unknown): boolean {
  const c = ch as { isThread?: () => boolean } | null;
  return typeof c?.isThread === "function" && c.isThread();
}

function isVoiceLike(ch: Channel): boolean {
  return ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice;
}

function sortGroup(type: ChannelType): ChannelType[] {
  if (TEXT_SORT.includes(type)) return TEXT_SORT;
  if (VOICE_SORT.includes(type)) return VOICE_SORT;
  return [type];
}

const REF_HINT_SETTINGS = "put these settings/overwrites in its channel.create op instead";

/** Existing channel from the guild cache; channels created in the same batch are rejected with `refHint`. */
function existingChannel(guild: Guild, ref: EntityRef, field = "channel", refHint = REF_HINT_SETTINGS): Channel | string {
  if (isRef(ref)) {
    return `${field} ${ref} is created in this batch; ${refHint}`;
  }
  const ch = guild.channels.cache.get(ref);
  if (!ch || isThreadLike(ch)) return `Unknown channel ${ref}`;
  return ch as Channel;
}

async function fetchChannel(guild: Guild, id: string): Promise<Channel> {
  try {
    const ch = await guild.channels.fetch(id, { force: true });
    if (!ch || isThreadLike(ch)) throw new DriftError(`channel ${id} no longer exists`);
    return ch as Channel;
  } catch (e) {
    if ((e as { code?: unknown }).code === 10003) throw new DriftError(`channel ${id} no longer exists`);
    throw e;
  }
}

function permsIn(me: GuildMember, ch: Channel | null): bigint {
  return ch ? me.permissionsIn(ch).bitfield : me.permissions.bitfield;
}

function missingFlags(have: bigint, need: readonly PermissionFlag[]): PermissionFlag[] {
  if (have & BIT.Administrator) return [];
  return need.filter((f) => (have & flagBit(f)) === 0n);
}

function botMissingError(have: bigint, need: readonly PermissionFlag[], where: string): string | null {
  const missing = missingFlags(have, need);
  return missing.length ? `The bot is missing ${missing.map(humanizeFlag).join(", ")} in ${where}` : null;
}

function where(ch: Channel | null): string {
  return ch ? `<#${ch.id}>` : "the server";
}

function isBotAdmin(guild: Guild, me: GuildMember): boolean {
  return guild.ownerId === me.id || (me.permissions.bitfield & BIT.Administrator) !== 0n;
}

function hasExplicitManageRoles(guild: Guild, me: GuildMember, ch: Channel): boolean {
  const ows = overwriteMapOf(ch.permissionOverwrites.cache);
  const ownIds = [me.id, ...[...me.roles.cache.keys()].filter((id) => id !== guild.id)];
  const explicit = ownIds.some((id) => (toBits(ows[id]).allow & BIT.ManageRoles) !== 0n);
  return explicit && (permsIn(me, ch) & BIT.ManageRoles) !== 0n;
}

/** Discord: overwrite bits may only be allowed/denied if the bot holds them in the guild or parent
 *  channel, unless it has an explicit ManageRoles overwrite in the channel. Setting ManageRoles itself
 *  needs Administrator or that same overwrite. */
function botOverwriteBitsError(guild: Guild, me: GuildMember, ch: Channel, parent: Channel | null, toggled: bigint): string | null {
  if (toggled === 0n || isBotAdmin(guild, me)) return null;
  if (hasExplicitManageRoles(guild, me, ch)) return null;
  if (toggled & BIT.ManageRoles) return "Only an Administrator bot can change Manage Permissions in a channel overwrite";
  const held = me.permissions.bitfield | (parent ? permsIn(me, parent) : 0n);
  const missing = bitsToFlags(toggled & ~held);
  return missing.length ? `The bot can't change permissions it doesn't have: ${missing.map(humanizeFlag).join(", ")}` : null;
}

/** Discord validates create-time overwrites against the bot's guild-level permissions. */
function botCreateBitsError(guild: Guild, me: GuildMember, bits: bigint): string | null {
  if (bits === 0n || isBotAdmin(guild, me)) return null;
  if (bits & BIT.ManageRoles) return "Only an Administrator bot can set Manage Permissions in a channel overwrite";
  const missing = bitsToFlags(bits & ~me.permissions.bitfield);
  return missing.length ? `The bot can't set permissions it doesn't have: ${missing.map(humanizeFlag).join(", ")}` : null;
}

function botMemberInput(guild: Guild, me: GuildMember) {
  return {
    memberId: me.id,
    isOwner: guild.ownerId === me.id,
    roleIds: [...me.roles.cache.keys()],
    basePermissions: me.permissions.bitfield,
    guildId: guild.id,
  };
}

function lockoutBits(type: ChannelType): bigint {
  return BIT.ViewChannel | BIT.ManageRoles | (VOICE_SORT.includes(type) ? BIT.Connect : 0n);
}

function botLockoutError(guild: Guild, me: GuildMember, type: ChannelType, before: OverwriteMap, after: OverwriteMap, place: string, mask = ~0n): string | null {
  if (isBotAdmin(guild, me)) return null;
  const input = botMemberInput(guild, me);
  const lost = memberPermissionsWith(input, before) & ~memberPermissionsWith(input, after) & lockoutBits(type) & mask;
  return lost
    ? `This would remove the bot's ${listFlags(bitsToFlags(lost))} in ${place}. Grant the bot access in a separate request first.`
    : null;
}

/** Bot needs on an existing channel; voice channels also need Connect to be managed. */
function channelNeeds(ch: Channel, extra: readonly PermissionFlag[]): PermissionFlag[] {
  return ["ViewChannel", ...extra, ...(isVoiceLike(ch) ? (["Connect"] as const) : [])];
}

/** Bot needs in a parent scope: a category must also be visible to the bot. */
function scopeNeeds(scope: Channel | null, need: readonly PermissionFlag[]): PermissionFlag[] {
  return scope ? ["ViewChannel", ...need] : [...need];
}

/** Discord only lets Administrators put Manage Permissions into a channel overwrite. */
function adminIfManageRoles(bits: bigint): RequiredPermission[] {
  return bits & BIT.ManageRoles ? [{ scope: guildScope(), permissions: ["Administrator"] }] : [];
}

function invalidFlag(flags: Record<string, unknown>): string | null {
  const bad = Object.keys(flags).find((f) => !(PERMISSION_FLAGS as readonly string[]).includes(f));
  if (bad) return `Unknown permission flag ${bad}`;
  const badSetting = Object.entries(flags).find(([, v]) => v !== undefined && v !== "allow" && v !== "deny" && v !== "inherit");
  return badSetting ? `Invalid setting for ${badSetting[0]}` : null;
}

// Only the real @everyone gets a bare title, so a role named "everyone" can't pass for it.
function targetTitle(guild: Guild, ctx: PrepareContext | null, id: string, type: OverwriteType): string {
  if (id === guild.id) return "@everyone";
  if (isRef(id)) {
    const info = ctx?.refs.get(refName(id));
    return `\\@${md(info?.name ?? refName(id))} (new)`;
  }
  if (type === OverwriteType.Role) {
    const role = guild.roles.cache.get(id);
    return role ? `\\@${md(role.name)}${decoySuffix(role.name, id)}` : `role ${id}`;
  }
  const member = guild.members.cache.get(id);
  return member ? `\\@${md(member.user.username)}${decoySuffix(member.user.username, id)}` : `member ${id}`;
}

function decoySuffix(name: string, id: string): string {
  return /^(everyone|here)$/i.test(name.trim()) ? ` (${id})` : "";
}

function targetMention(guild: Guild, ctx: PrepareContext, id: string, type: OverwriteType): string {
  if (id === guild.id) return "@everyone";
  return ctx.label(id, type === OverwriteType.Role ? "role" : "member");
}

function listFlags(flags: PermissionFlag[]): string {
  return flags.map(humanizeFlag).join(", ");
}

/** "allow A, B · deny C · reset D" for one target's change. */
function changePhrase(before: Bits, after: Bits): string {
  const parts: Record<OverwriteSetting, PermissionFlag[]> = { allow: [], deny: [], inherit: [] };
  for (const flag of bitsToFlags(toggledBits(before, after))) parts[settingOf(after, flagBit(flag))].push(flag);
  const out: string[] = [];
  if (parts.allow.length) out.push(`allow ${listFlags(parts.allow)}`);
  if (parts.deny.length) out.push(`deny ${listFlags(parts.deny)}`);
  if (parts.inherit.length) out.push(`reset ${listFlags(parts.inherit)}`);
  return out.join(" · ");
}

function overwriteList(map: OverwriteMap): { id: string; type: OverwriteType; allow: bigint; deny: bigint }[] {
  return Object.entries(map).map(([id, s]) => ({ id, type: s.type, allow: BigInt(s.allow), deny: BigInt(s.deny) }));
}

function writeOverwrite(guild: Guild, channelId: string, targetId: string, state: OverwriteState | null, reason: string): Promise<unknown> {
  const route = Routes.channelPermission(channelId, targetId);
  if (!state || isEmpty(toBits(state))) return guild.client.rest.delete(route, { reason });
  return guild.client.rest.put(route, { body: { id: targetId, type: state.type, allow: state.allow, deny: state.deny }, reason });
}

// ── Shared description of an overwrite change on an existing channel ────────

interface OverwriteChange {
  toggled: bigint;
  detail: DetailBlock[];
  warnings: Warning[];
  error: string | null;
}

function describeOverwriteChange(
  ctx: PrepareContext,
  ch: Channel,
  before: OverwriteMap,
  after: OverwriteMap,
  parentScope: Channel | null,
): OverwriteChange {
  const { guild, me } = ctx;
  const ids = changedTargets(before, after);
  const typeOf = (id: string) => (after[id] ?? before[id])?.type ?? OverwriteType.Role;
  const detail: DetailBlock[] = ids.map((id) => ({
    kind: "diff",
    title: targetTitle(guild, ctx, id, typeOf(id)),
    lines: overwriteDiffLines(toBits(before[id]), toBits(after[id])),
  }));
  const warnings: Warning[] = [];
  const mention = `<#${ch.id}>`;

  if (ids.includes(guild.id)) warnings.push({ kind: "everyone_changed", text: `@everyone permissions change in ${mention}` });
  for (const id of ids) {
    const risky = riskyGrants(toBits(before[id]), toBits(after[id]));
    if (risky.length) {
      warnings.push({ kind: "risky_grant", text: `${targetMention(guild, ctx, id, typeOf(id))} gets ${listFlags(risky)} in ${mention}` });
    }
  }
  const everyoneBase = guild.roles.everyone.permissions.bitfield;
  if (!everyoneCanView(everyoneBase, guild.id, before) && everyoneCanView(everyoneBase, guild.id, after)) {
    warnings.push({ kind: "private_to_public", text: `${mention} becomes visible to everyone` });
  }
  if (ch.type === ChannelType.GuildCategory && ids.length) {
    const children = [...guild.channels.cache.values()].filter((c) => !isThreadLike(c) && (c as Channel).parentId === ch.id) as Channel[];
    const unsynced = children.filter((c) => prop<boolean | null>(c, "permissionsLocked") === false);
    const synced = children.filter((c) => prop<boolean | null>(c, "permissionsLocked") !== false);
    if (unsynced.length) {
      warnings.push({ kind: "unsynced_children", text: `Not synced, so unaffected: ${unsynced.map((c) => `<#${c.id}>`).join(", ")}` });
    }
    if (synced.length) {
      detail.push({ kind: "text", text: `Synced channels that follow this category: ${synced.map((c) => `<#${c.id}>`).join(", ")}` });
    }
  }

  const toggled = toggledBetween(before, after);
  const error = botOverwriteBitsError(guild, me, ch, parentScope, toggled) ?? botLockoutError(guild, me, ch.type, before, after, mention);
  return { toggled, detail, warnings, error };
}

/** A sync replaces the whole overwrite list, so targets the category lacks would be silently dropped. */
function syncDropsError(guild: Guild, ch: Channel, before: OverwriteMap, dest: OverwriteMap): string | null {
  const dropped = Object.keys(before).filter((id) => !isEmpty(toBits(before[id])) && isEmpty(toBits(dest[id])));
  if (!dropped.length) return null;
  const names = dropped.map((id) => (id === guild.id ? "@everyone" : before[id]!.type === OverwriteType.Member ? `<@${id}>` : `<@&${id}>`));
  return `Syncing <#${ch.id}> would drop its overwrites for ${names.join(", ")}, which the category doesn't have. Clear those with overwrite.clear in a separate request first, then sync.`;
}

function toggledFor(scope: PermissionScope, bits: bigint): ToggledPermissions[] {
  return bits ? [{ scope, bits: bitsToFlags(bits) }] : [];
}

// ── Overwrite plans: set / clear / lock ─────────────────────────────────────

interface PlannedOverwrite {
  /** Existing id or `$ref:` of a role created earlier in the batch. */
  id: EntityRef;
  type: OverwriteType;
  before: OverwriteState | null;
  after: OverwriteState | null;
}

interface PlanSnapshot {
  channelId: string;
  /** Written in this order. */
  targets: PlannedOverwrite[];
}

function planMaps(before: OverwriteMap, targets: PlannedOverwrite[]): OverwriteMap {
  const after: OverwriteMap = { ...before };
  for (const t of targets) {
    if (t.after && !isEmpty(toBits(t.after))) after[t.id] = t.after;
    else delete after[t.id];
  }
  return after;
}

function plannedTarget(id: string, type: OverwriteType, before: OverwriteMap, afterBits: Bits): PlannedOverwrite {
  return { id, type, before: before[id] ?? null, after: isEmpty(afterBits) ? null : toState(type, afterBits) };
}

function botOverwriteBase(ctx: PrepareContext | ApplyContext, ch: Channel): string | null {
  return botMissingError(permsIn(ctx.me, ch), channelNeeds(ch, ["ManageRoles"]), where(ch));
}

async function applyPlan(ctx: ApplyContext, snap: PlanSnapshot): Promise<void> {
  const { guild, me } = ctx;
  const ch = await fetchChannel(guild, snap.channelId);
  const live = overwriteMapOf(ch.permissionOverwrites.cache);
  const resolved = snap.targets.map((t) => ({ ...t, id: ctx.resolve(t.id) }));
  for (const t of resolved) {
    if (!sameBits(toBits(live[t.id]), toBits(t.before))) {
      throw new DriftError(`permissions for ${t.id === guild.id ? "@everyone" : t.id} in #${md(ch.name)} changed since this was proposed`);
    }
  }
  const baseError = botOverwriteBase(ctx, ch);
  if (baseError) throw new Error(baseError);
  let toggled = 0n;
  for (const t of resolved) toggled |= toggledBits(toBits(t.before), toBits(t.after));
  const parent = ch.parentId ? await fetchChannel(guild, ch.parentId) : null;
  const bitsError =
    botOverwriteBitsError(guild, me, ch, parent, toggled) ??
    botLockoutError(guild, me, ch.type, live, planMaps(live, resolved), `<#${ch.id}>`);
  if (bitsError) throw new Error(bitsError);
  for (const [i, t] of resolved.entries()) {
    try {
      await writeOverwrite(guild, ch.id, t.id, t.after, ctx.reason);
    } catch (err) {
      if (i === 0) throw err;
      throw new PartialError(`${i} of ${resolved.length} overwrite changes were written, then one failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

interface ResolvedTarget {
  id: string;
  type: OverwriteType;
  member: GuildMember | null;
}

/** `existing`: overwrites already on the channel, so a member who left can still have theirs cleared. */
async function resolveTarget(ctx: PrepareContext, target: OverwriteTarget, allowRef: boolean, existing?: OverwriteMap): Promise<ResolvedTarget | string> {
  const { guild } = ctx;
  if (target.type === "role") {
    if (isRef(target.id)) {
      if (!allowRef) return `${target.id} is a new role and has no overwrite here`;
      const info = ctx.refs.get(refName(target.id));
      if (!info || info.entity !== "role") return `${target.id} is not a role created earlier in this batch`;
      return { id: target.id, type: OverwriteType.Role, member: null };
    }
    if (!guild.roles.cache.has(target.id)) return `Unknown role ${target.id}`;
    return { id: target.id, type: OverwriteType.Role, member: null };
  }
  if (isRef(target.id)) return `A member target can't be a $ref`;
  const member = await guild.members.fetch({ user: target.id, force: true }).catch(() => null);
  if (!member) {
    if (existing?.[target.id]?.type === OverwriteType.Member) return { id: target.id, type: OverwriteType.Member, member: null };
    return `Unknown member ${target.id}`;
  }
  return { id: target.id, type: OverwriteType.Member, member };
}

function noEffectWarning(guild: Guild, target: ResolvedTarget): Warning[] {
  const m = target.member;
  if (!m) return [];
  if (m.id === guild.ownerId || (m.permissions.bitfield & BIT.Administrator) !== 0n) {
    return [{ kind: "no_effect", text: `<@${m.id}> is the server owner or an Administrator, so this overwrite has no effect` }];
  }
  return [];
}

function parentOf(guild: Guild, ch: Channel): Channel | null {
  return ch.parentId ? ((guild.channels.cache.get(ch.parentId) as Channel | undefined) ?? null) : null;
}

const overwriteSet: OpHandler<"overwrite.set"> = {
  kinds: ["overwrite.set"],
  async prepare(ctx, op: OverwriteSetOp, index): Promise<PrepareResult> {
    const { guild } = ctx;
    const ch = existingChannel(guild, op.channel);
    if (typeof ch === "string") return fail(ch);
    const badFlag = invalidFlag(op.flags);
    if (badFlag) return fail(badFlag);
    const target = await resolveTarget(ctx, op.target, true);
    if (typeof target === "string") return fail(target);
    const before = overwriteMapOf(ch.permissionOverwrites.cache);
    const existing = before[target.id];
    if (existing && existing.type !== target.type) return fail(`The existing overwrite for ${target.id} is not a ${op.target.type} overwrite`);
    const afterBits = applyFlags(toBits(existing), op.flags);
    if (sameBits(toBits(existing), afterBits)) return fail(`No change: those flags are already set for that target in <#${ch.id}>`);

    const planned = plannedTarget(target.id, target.type, before, afterBits);
    const change = describeOverwriteChange(ctx, ch, before, planMaps(before, [planned]), parentOf(guild, ch));
    const error = botOverwriteBase(ctx, ch) ?? change.error;
    if (error) return fail(error);

    const snapshot: PlanSnapshot = { channelId: ch.id, targets: [planned] };
    return {
      index,
      op,
      summary: `**Set ${targetMention(guild, ctx, target.id, target.type)} in <#${ch.id}>**: ${changePhrase(toBits(existing), afterBits)}`,
      detail: change.detail,
      required: [{ scope: channelScope(ch.id), permissions: ["ManageRoles"] }, ...adminIfManageRoles(change.toggled)],
      toggled: toggledFor(channelScope(ch.id), change.toggled),
      warnings: [...change.warnings, ...noEffectWarning(guild, target)],
      snapshot,
    };
  },
  async apply(ctx, prepared) {
    await applyPlan(ctx, prepared.snapshot as PlanSnapshot);
    return {};
  },
};

const overwriteClear: OpHandler<"overwrite.clear"> = {
  kinds: ["overwrite.clear"],
  async prepare(ctx, op: OverwriteClearOp, index): Promise<PrepareResult> {
    const { guild } = ctx;
    const ch = existingChannel(guild, op.channel);
    if (typeof ch === "string") return fail(ch);
    const before = overwriteMapOf(ch.permissionOverwrites.cache);
    const target = await resolveTarget(ctx, op.target, false, before);
    if (typeof target === "string") return fail(target);
    const existing = before[target.id];
    if (!existing || isEmpty(toBits(existing))) return fail(`There is no overwrite for that target in <#${ch.id}>`);
    if (existing.type !== target.type) return fail(`The existing overwrite for ${target.id} is not a ${op.target.type} overwrite`);

    const planned = plannedTarget(target.id, target.type, before, NO_BITS);
    const change = describeOverwriteChange(ctx, ch, before, planMaps(before, [planned]), parentOf(guild, ch));
    const error = botOverwriteBase(ctx, ch) ?? change.error;
    if (error) return fail(error);

    const snapshot: PlanSnapshot = { channelId: ch.id, targets: [planned] };
    return {
      index,
      op,
      summary: `**Clear ${targetMention(guild, ctx, target.id, target.type)}'s overwrite in <#${ch.id}>**`,
      detail: change.detail,
      required: [{ scope: channelScope(ch.id), permissions: ["ManageRoles"] }, ...adminIfManageRoles(change.toggled)],
      toggled: toggledFor(channelScope(ch.id), change.toggled),
      warnings: change.warnings,
      snapshot,
    };
  },
  async apply(ctx, prepared) {
    await applyPlan(ctx, prepared.snapshot as PlanSnapshot);
    return {};
  },
};

const channelLock: OpHandler<"channel.lock"> = {
  kinds: ["channel.lock"],
  async prepare(ctx, op: ChannelLockOp, index): Promise<PrepareResult> {
    const { guild } = ctx;
    const ch = existingChannel(guild, op.channel);
    if (typeof ch === "string") return fail(ch);
    const allowRoles = op.allowRoles ?? [];
    if (op.unlock && allowRoles.length) {
      return fail("allowRoles only applies when locking; to change a role's overwrite on unlock use overwrite.set");
    }
    for (const id of allowRoles) {
      if (id === guild.id) return fail("allowRoles can't include @everyone");
      const r = await resolveTarget(ctx, { type: "role", id }, true);
      if (typeof r === "string") return fail(r);
    }
    if (new Set(allowRoles).size !== allowRoles.length) return fail("allowRoles has duplicates");

    const before = overwriteMapOf(ch.permissionOverwrites.cache);
    const everyoneBefore = toBits(before[guild.id]);
    // Unlock only undoes denies, so explicit allows an admin set stay in place.
    const flags = op.unlock ? LOCK_FLAGS.filter((f) => settingOf(everyoneBefore, flagBit(f)) === "deny") : LOCK_FLAGS;
    const setting: OverwriteSetting = op.unlock ? "inherit" : "deny";
    const everyoneAfter = applyFlags(everyoneBefore, Object.fromEntries(flags.map((f) => [f, setting])));
    // Staff allows go first so they never lose posting while @everyone is denied.
    const targets: PlannedOverwrite[] = allowRoles.map((id) =>
      plannedTarget(id, OverwriteType.Role, before, applyFlags(toBits(before[id]), { SendMessages: "allow" })),
    );
    targets.push(plannedTarget(guild.id, OverwriteType.Role, before, everyoneAfter));
    const changing = targets.filter((t) => !sameBits(toBits(t.before), toBits(t.after)));
    if (!changing.length) return fail(`<#${ch.id}> is already ${op.unlock ? "unlocked" : "locked"}`);

    const after = planMaps(before, changing);
    const change = describeOverwriteChange(ctx, ch, before, after, parentOf(guild, ch));
    const error = botOverwriteBase(ctx, ch) ?? change.error;
    if (error) return fail(error);

    const warnings = [...change.warnings];
    if (!op.unlock) {
      const allowSet = new Set(allowRoles);
      for (const [id, st] of Object.entries(after)) {
        if (id === guild.id || allowSet.has(id) || !(toBits(st).allow & BIT.SendMessages)) continue;
        const who = st.type === OverwriteType.Role ? `<@&${id}>` : `<@${id}>`;
        warnings.push({ kind: "lock_incomplete", text: `${who} can still post in <#${ch.id}>. Its own allow overrides the lock.` });
      }
    }

    const who = allowRoles.map((id) => ctx.label(id, "role")).join(", ");
    const summary = op.unlock
      ? `**Unlock <#${ch.id}>**: @everyone can post again`
      : who
        ? `**Lock <#${ch.id}>**: only ${who} can post`
        : `**Lock <#${ch.id}>**: members can't post`;
    const snapshot: PlanSnapshot = { channelId: ch.id, targets: changing };
    return {
      index,
      op,
      summary,
      detail: change.detail,
      required: [{ scope: channelScope(ch.id), permissions: ["ManageRoles"] }, ...adminIfManageRoles(change.toggled)],
      toggled: toggledFor(channelScope(ch.id), change.toggled),
      warnings,
      snapshot,
    };
  },
  async apply(ctx, prepared) {
    await applyPlan(ctx, prepared.snapshot as PlanSnapshot);
    return {};
  },
};

// ── channel.sync ────────────────────────────────────────────────────────────

interface SyncSnapshot {
  channelId: string;
  parentId: string;
  channel: OverwriteMap;
  parent: OverwriteMap;
}

const channelSync: OpHandler<"channel.sync"> = {
  kinds: ["channel.sync"],
  async prepare(ctx, op: ChannelSyncOp, index): Promise<PrepareResult> {
    const { guild, me } = ctx;
    const ch = existingChannel(guild, op.channel, "channel", "a new channel already starts synced with its category");
    if (typeof ch === "string") return fail(ch);
    const parent = parentOf(guild, ch);
    if (!parent) return fail(`<#${ch.id}> is not in a category, so there is nothing to sync with`);
    const before = overwriteMapOf(ch.permissionOverwrites.cache);
    const after = overwriteMapOf(parent.permissionOverwrites.cache);
    if (sameOverwriteMaps(before, after)) return fail(`<#${ch.id}> is already synced with ${parent.name}`);
    const dropsError = syncDropsError(guild, ch, before, after);
    if (dropsError) return fail(dropsError);

    const change = describeOverwriteChange(ctx, ch, before, after, parent);
    const error = botMissingError(permsIn(me, ch), channelNeeds(ch, ["ManageChannels", "ManageRoles"]), where(ch)) ?? change.error;
    if (error) return fail(error);

    const snapshot: SyncSnapshot = { channelId: ch.id, parentId: parent.id, channel: before, parent: after };
    return {
      index,
      op,
      summary: `**Sync <#${ch.id}>** with ${md(parent.name)}'s permissions`,
      detail: change.detail,
      required: [{ scope: channelScope(ch.id), permissions: ["ManageChannels", "ManageRoles"] }, ...adminIfManageRoles(change.toggled)],
      toggled: toggledFor(channelScope(ch.id), change.toggled),
      warnings: change.warnings,
      snapshot,
    };
  },
  async apply(ctx, prepared) {
    const { guild, me } = ctx;
    const snap = prepared.snapshot as SyncSnapshot;
    const ch = await fetchChannel(guild, snap.channelId);
    if (ch.parentId !== snap.parentId) throw new DriftError(`#${md(ch.name)} moved to another category since this was proposed`);
    if (!sameOverwriteMaps(overwriteMapOf(ch.permissionOverwrites.cache), snap.channel)) {
      throw new DriftError(`#${md(ch.name)}'s permissions changed since this was proposed`);
    }
    const parent = await fetchChannel(guild, snap.parentId);
    if (!sameOverwriteMaps(overwriteMapOf(parent.permissionOverwrites.cache), snap.parent)) {
      throw new DriftError(`${md(parent.name)}'s permissions changed since this was proposed`);
    }
    const error =
      syncDropsError(guild, ch, snap.channel, snap.parent) ??
      botMissingError(permsIn(me, ch), channelNeeds(ch, ["ManageChannels", "ManageRoles"]), where(ch)) ??
      botOverwriteBitsError(guild, me, ch, parent, toggledBetween(snap.channel, snap.parent)) ??
      botLockoutError(guild, me, ch.type, snap.channel, snap.parent, `<#${ch.id}>`);
    if (error) throw new Error(error);
    await (ch as unknown as Editable).edit({ permissionOverwrites: overwriteList(snap.parent), reason: ctx.reason });
    return {};
  },
};

interface Editable {
  edit(options: Record<string, unknown>): Promise<unknown>;
}

// ── channel.move ────────────────────────────────────────────────────────────

interface MoveSnapshot {
  channelId: string;
  fromParentId: string | null;
  /** Destination category: existing id, `$ref:`, or null for top level. */
  toParent: EntityRef | null;
  parentChanges: boolean;
  /** undefined = end, null = first. */
  after?: string | null;
  sync?: { channel: OverwriteMap; dest: OverwriteMap };
}

function sortedSiblings(channels: Iterable<unknown>, parentId: string | null, type: ChannelType, excludeId: string): Channel[] {
  const group = sortGroup(type);
  const isCategory = type === ChannelType.GuildCategory;
  return ([...channels] as Channel[])
    .filter((c) => !isThreadLike(c) && c.id !== excludeId && group.includes(c.type) && (isCategory || (c.parentId ?? null) === parentId))
    .sort((a, b) => a.rawPosition - b.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
}

/** Positions body for one move. Only the moved channel's entry carries parent_id (API error 40009). */
export function buildPositionsBody(
  siblings: Channel[],
  moved: Channel,
  after: string | null | undefined,
  parent: { id: string | null; lockPermissions: boolean } | null,
): Record<string, unknown>[] {
  const order = [...siblings];
  const at = after === undefined ? order.length : after === null ? 0 : order.findIndex((c) => c.id === after) + 1;
  order.splice(at, 0, moved);
  return order.map((c, position) => {
    const entry: Record<string, unknown> = { id: c.id, position };
    if (c.id === moved.id && parent) {
      entry.parent_id = parent.id;
      if (parent.lockPermissions) entry.lock_permissions = true;
    }
    return entry;
  });
}

const channelMove: OpHandler<"channel.move"> = {
  kinds: ["channel.move"],
  async prepare(ctx, op: ChannelMoveOp, index): Promise<PrepareResult> {
    const { guild, me } = ctx;
    const ch = existingChannel(guild, op.channel, "channel", "set its parent in its channel.create op instead");
    if (typeof ch === "string") return fail(ch);
    const isCategory = ch.type === ChannelType.GuildCategory;
    const fromParentId = ch.parentId ?? null;
    const fromParent = parentOf(guild, ch);

    let toParent: EntityRef | null = fromParentId;
    let destCategory: Channel | null = fromParent;
    let destName = fromParent?.name ?? "top level";
    if (op.parent !== undefined) {
      if (isCategory && op.parent !== null) return fail("A category can't be moved into another category");
      if (op.parent === null) {
        toParent = null;
        destCategory = null;
        destName = "top level";
      } else if (isRef(op.parent)) {
        const info = ctx.refs.get(refName(op.parent));
        if (!info || info.entity !== "channel" || !info.isCategory) return fail(`${op.parent} is not a category created earlier in this batch`);
        toParent = op.parent;
        destCategory = null;
        destName = info.name;
      } else {
        const cat = guild.channels.cache.get(op.parent);
        if (!cat || cat.type !== ChannelType.GuildCategory) return fail(`${op.parent} is not a category`);
        toParent = cat.id;
        destCategory = cat as Channel;
        destName = cat.name;
      }
    }
    const parentChanges = toParent !== fromParentId;

    let afterChannel: Channel | null = null;
    if (op.after !== undefined && op.after !== null) {
      const sib = existingChannel(guild, op.after, "after", "channels created in this batch go at the end; move them in a later batch");
      if (typeof sib === "string") return fail(sib);
      if (sib.id === ch.id) return fail("A channel can't be placed after itself");
      if (!sortGroup(ch.type).includes(sib.type)) return fail(`<#${sib.id}> is in a different group (text vs voice vs category)`);
      if (!isCategory && (sib.parentId ?? null) !== toParent) return fail(`<#${sib.id}> is not in ${destName}`);
      afterChannel = sib;
    }

    const required: RequiredPermission[] = [{ scope: channelScope(ch.id), permissions: ["ManageChannels"] }];
    const destScope = destCategory ? channelScope(destCategory.id) : guildScope();
    required.push({ scope: destScope, permissions: ["ManageChannels"] });

    let error =
      botMissingError(permsIn(me, ch), channelNeeds(ch, ["ManageChannels"]), where(ch)) ??
      botMissingError(permsIn(me, destCategory), scopeNeeds(destCategory, ["ManageChannels"]), where(destCategory));

    let detail: DetailBlock[] = [];
    let warnings: Warning[] = [];
    let toggled: ToggledPermissions[] = [];
    let sync: MoveSnapshot["sync"];
    if (op.syncPermissions) {
      if (toParent === null) return fail("syncPermissions needs a destination category");
      if (!destCategory) return fail("syncPermissions can't target a category created in this batch; set overwrites on the new channel instead");
      const before = overwriteMapOf(ch.permissionOverwrites.cache);
      const dest = overwriteMapOf(destCategory.permissionOverwrites.cache);
      const dropsError = syncDropsError(guild, ch, before, dest);
      if (dropsError) return fail(dropsError);
      const change = describeOverwriteChange(ctx, ch, before, dest, destCategory);
      required.push({ scope: channelScope(ch.id), permissions: ["ManageRoles"] }, ...adminIfManageRoles(change.toggled));
      toggled = toggledFor(channelScope(ch.id), change.toggled);
      detail = change.detail;
      warnings = change.warnings;
      error ??= botMissingError(permsIn(me, ch), ["ManageRoles"], where(ch)) ?? change.error;
      sync = { channel: before, dest };
    }
    if (error) return fail(error);

    const afterLabel = afterChannel ? ` after <#${afterChannel.id}>` : op.after === null ? " to the top" : "";
    const syncLabel = op.syncPermissions ? " and sync its permissions" : "";
    const summary = parentChanges
      ? `**Move <#${ch.id}>** to ${toParent === null ? "top level" : md(destName)}${afterLabel}${syncLabel}`
      : `**Move <#${ch.id}>**${afterLabel || " to the bottom"}${op.after === undefined && !afterLabel ? ` of ${md(destName)}` : ""}${syncLabel}`;
    if (parentChanges) {
      const tree: string[] = [
        `  ${fence(fromParent?.name ?? "(top level)")}`,
        `- #${fence(ch.name)}`,
        `  ${toParent === null ? "(top level)" : fence(destName)}`,
      ];
      if (afterChannel) tree.push(`  #${fence(afterChannel.name)}`);
      tree.push(`+ #${fence(ch.name)}`);
      detail = [{ kind: "diff", lines: tree }, ...detail];
    }

    const snapshot: MoveSnapshot = { channelId: ch.id, fromParentId, toParent, parentChanges, sync };
    if (op.after !== undefined) snapshot.after = op.after;
    return { index, op, summary, detail, required, toggled, warnings, snapshot };
  },
  async apply(ctx, prepared) {
    const { guild, me } = ctx;
    const snap = prepared.snapshot as MoveSnapshot;
    const ch = await fetchChannel(guild, snap.channelId);
    if ((ch.parentId ?? null) !== snap.fromParentId) throw new DriftError(`#${md(ch.name)} moved to another category since this was proposed`);
    const destId = snap.toParent === null ? null : ctx.resolve(snap.toParent);
    const dest = destId ? await fetchChannel(guild, destId) : null;
    if (snap.sync) {
      if (!sameOverwriteMaps(overwriteMapOf(ch.permissionOverwrites.cache), snap.sync.channel)) {
        throw new DriftError(`#${md(ch.name)}'s permissions changed since this was proposed`);
      }
      if (!dest || !sameOverwriteMaps(overwriteMapOf(dest.permissionOverwrites.cache), snap.sync.dest)) {
        throw new DriftError(`${dest ? md(dest.name) : "the destination"}'s permissions changed since this was proposed`);
      }
    }
    const all = await guild.channels.fetch();
    const after = snap.after === undefined || snap.after === null ? snap.after : ctx.resolve(snap.after);
    const siblings = sortedSiblings([...all.values()].filter((c) => c !== null), destId, ch.type, ch.id);
    if (typeof after === "string" && !siblings.some((c) => c.id === after)) {
      throw new DriftError(`<#${after}> is no longer next to the destination`);
    }

    let error =
      botMissingError(permsIn(me, ch), channelNeeds(ch, ["ManageChannels"]), where(ch)) ??
      botMissingError(permsIn(me, dest), scopeNeeds(dest, ["ManageChannels"]), where(dest));
    if (!error && snap.sync) {
      error = syncDropsError(guild, ch, snap.sync.channel, snap.sync.dest) ??
        botMissingError(permsIn(me, ch), ["ManageRoles"], where(ch)) ??
        botOverwriteBitsError(guild, me, ch, dest, toggledBetween(snap.sync.channel, snap.sync.dest)) ??
        botLockoutError(guild, me, ch.type, snap.sync.channel, snap.sync.dest, `<#${ch.id}>`);
    }
    if (error) throw new Error(error);

    const lockInRequest = !!snap.sync && snap.parentChanges;
    const body = buildPositionsBody(siblings, ch, after, snap.parentChanges ? { id: destId, lockPermissions: lockInRequest } : null);
    await guild.client.rest.patch(Routes.guildChannels(guild.id), { body, reason: ctx.reason });
    if (snap.sync && !lockInRequest) {
      try {
        await (ch as unknown as Editable).edit({ permissionOverwrites: overwriteList(snap.sync.dest), reason: ctx.reason });
      } catch (err) {
        throw new PartialError(`moved #${md(ch.name)} but couldn't sync its permissions: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return {};
  },
};

// ── channel.clone ───────────────────────────────────────────────────────────

interface CloneSnapshot {
  sourceId: string;
  parentId: string | null;
  overwrites: OverwriteMap;
  name: string;
  /** The source settings `clone()` copies, as reviewed. */
  settings: CloneSettings;
}

const CLONE_FIELDS = ["type", "topic", "nsfw", "bitrate", "userLimit", "rateLimitPerUser"] as const;
type CloneSettings = Record<(typeof CLONE_FIELDS)[number], unknown>;

function cloneSettings(ch: Channel): CloneSettings {
  return Object.fromEntries(CLONE_FIELDS.map((k) => [k, prop<unknown>(ch, k) ?? null])) as CloneSettings;
}

function newChannelDiffs(guild: Guild, ctx: PrepareContext | null, map: OverwriteMap): DetailBlock[] {
  return Object.entries(map).map(([id, s]) => ({
    kind: "diff",
    title: targetTitle(guild, ctx, id, s.type),
    lines: overwriteDiffLines(NO_BITS, toBits(s)),
  }));
}

function createWarnings(guild: Guild, ctx: PrepareContext, map: OverwriteMap, where: string): Warning[] {
  const warnings: Warning[] = [];
  if (map[guild.id]) warnings.push({ kind: "everyone_changed", text: `@everyone gets an overwrite in ${where}` });
  for (const [id, s] of Object.entries(map)) {
    const risky = riskyGrants(NO_BITS, toBits(s));
    if (risky.length) warnings.push({ kind: "risky_grant", text: `${targetMention(guild, ctx, id, s.type)} gets ${listFlags(risky)} in ${where}` });
  }
  return warnings;
}

function nameError(name: string): string | null {
  if (!name.length || name.length > 100) return "Channel names must be 1–100 characters";
  return hasControlChars(name) ? "Channel names can't contain line breaks or null characters" : null;
}

function allBits(map: OverwriteMap): bigint {
  let bits = 0n;
  for (const s of Object.values(map)) bits |= BigInt(s.allow) | BigInt(s.deny);
  return bits;
}

const channelClone: OpHandler<"channel.clone"> = {
  kinds: ["channel.clone"],
  async prepare(ctx, op: ChannelCloneOp, index): Promise<PrepareResult> {
    const { guild, me } = ctx;
    const src = existingChannel(guild, op.source, "source", "create the copy with its own channel.create op instead");
    if (typeof src === "string") return fail(src);
    const name = op.name ?? src.name;
    const invalidName = nameError(name);
    if (invalidName) return fail(invalidName);
    const parent = parentOf(guild, src);
    const scope = parent ? channelScope(parent.id) : guildScope();
    const overwrites = overwriteMapOf(src.permissionOverwrites.cache);
    const bits = allBits(overwrites);
    const need: PermissionFlag[] = bits ? ["ManageChannels", "ManageRoles"] : ["ManageChannels"];
    const error =
      botMissingError(permsIn(me, src), channelNeeds(src, []), where(src)) ??
      botMissingError(permsIn(me, parent), scopeNeeds(parent, need), where(parent)) ??
      botCreateBitsError(guild, me, bits);
    if (error) return fail(error);

    const snapshot: CloneSnapshot = { sourceId: src.id, parentId: parent?.id ?? null, overwrites, name, settings: cloneSettings(src) };
    const detail: DetailBlock[] = [{ kind: "text", text: `Copies <#${src.id}>'s settings and ${Object.keys(overwrites).length} permission overwrite(s)` }];
    return {
      index,
      op,
      summary: `**Clone <#${src.id}>** as #${md(name)}${parent ? ` in ${md(parent.name)}` : ""}`,
      detail: [...detail, ...newChannelDiffs(guild, ctx, overwrites)],
      // Viewing the source keeps an approver from copying a channel they can't see.
      required: [{ scope: channelScope(src.id), permissions: ["ViewChannel"] }, { scope, permissions: need }, ...adminIfManageRoles(bits)],
      toggled: toggledFor(scope, bits),
      warnings: createWarnings(guild, ctx, overwrites, `the copy of <#${src.id}>`),
      snapshot,
    };
  },
  async apply(ctx, prepared) {
    const { guild, me } = ctx;
    const snap = prepared.snapshot as CloneSnapshot;
    const src = await fetchChannel(guild, snap.sourceId);
    if ((src.parentId ?? null) !== snap.parentId) throw new DriftError(`#${md(src.name)} moved to another category since this was proposed`);
    if (!sameOverwriteMaps(overwriteMapOf(src.permissionOverwrites.cache), snap.overwrites)) {
      throw new DriftError(`#${md(src.name)}'s permissions changed since this was proposed`);
    }
    const live = cloneSettings(src);
    const changed = CLONE_FIELDS.find((k) => live[k] !== snap.settings?.[k]);
    if (changed) throw new DriftError(`#${md(src.name)}'s settings changed since this was proposed`);
    const parent = snap.parentId ? await fetchChannel(guild, snap.parentId) : null;
    const bits = allBits(snap.overwrites);
    const error =
      botMissingError(permsIn(me, src), channelNeeds(src, []), where(src)) ??
      botMissingError(permsIn(me, parent), scopeNeeds(parent, bits ? ["ManageChannels", "ManageRoles"] : ["ManageChannels"]), where(parent)) ??
      botCreateBitsError(guild, me, bits);
    if (error) throw new Error(error);
    const created = (await (src as unknown as { clone(o: { name: string; reason: string }): Promise<{ id: string }> }).clone({
      name: snap.name,
      reason: ctx.reason,
    }));
    return { createdId: created.id };
  },
};

// ── channel.create ──────────────────────────────────────────────────────────

interface PlannedCreateOverwrite {
  id: EntityRef;
  type: OverwriteType;
  allow: string;
  deny: string;
}

interface CreateSnapshot {
  /** Existing category id, `$ref:`, or null for top level. */
  parent: EntityRef | null;
  overwrites: PlannedCreateOverwrite[];
}

const TOPIC_TYPES: CreatableChannelType[] = ["text", "announcement", "forum"];
const COMMUNITY_TYPES: CreatableChannelType[] = ["announcement", "forum", "stage"];

function intIn(v: number, min: number, max: number): boolean {
  return Number.isInteger(v) && v >= min && v <= max;
}

function validateCreate(guild: Guild, op: ChannelCreateOp): string | null {
  const invalidName = nameError(op.name);
  if (invalidName) return invalidName;
  if (!Object.hasOwn(CREATE_TYPES, op.type)) return `Unsupported channel type ${op.type}`;
  if (COMMUNITY_TYPES.includes(op.type) && !guild.features.includes("COMMUNITY")) return `${op.type} channels need a Community server`;
  if (op.topic !== undefined && !TOPIC_TYPES.includes(op.type)) return `${op.type} channels have no topic`;
  // Create Guild Channel documents 1024 for every type; edit the channel afterwards for a longer forum topic.
  if (op.topic !== undefined && op.topic.length > 1024) return "Topics are limited to 1024 characters when creating a channel";
  if (op.slowmodeSeconds !== undefined && (op.type === "category" || op.type === "announcement" || !intIn(op.slowmodeSeconds, 0, 21600))) {
    return "slowmodeSeconds must be a whole number 0–21600 and isn't available on categories or announcement channels";
  }
  if (op.nsfw !== undefined && op.type === "category") return "Categories can't be marked NSFW";
  return null;
}

function createdMap(overwrites: { id: string; type: OverwriteType; allow: bigint; deny: bigint }[]): OverwriteMap {
  return Object.fromEntries(overwrites.map((o) => [o.id, toState(o.type, { allow: o.allow, deny: o.deny })]));
}

// Assumes explicit create-time overwrites replace the category's rather than merging with them.
// Manage Permissions is excluded: a non-Admin bot can't put it in create-time overwrites, so requiring it could never be satisfied.
function createLockoutError(guild: Guild, me: GuildMember, type: ChannelType, parent: Channel | null, map: OverwriteMap, name: string): string | null {
  const baseline = parent ? overwriteMapOf(parent.permissionOverwrites.cache) : {};
  const after = Object.keys(map).length ? map : baseline;
  return botLockoutError(guild, me, type, baseline, after, `the new #${md(name)}`, ~BIT.ManageRoles);
}

const channelCreate: OpHandler<"channel.create"> = {
  kinds: ["channel.create"],
  async prepare(ctx, op: ChannelCreateOp, index): Promise<PrepareResult> {
    const { guild, me } = ctx;
    const invalid = validateCreate(guild, op);
    if (invalid) return fail(invalid);

    let parent: EntityRef | null = null;
    let parentLabel = "";
    let parentChannel: Channel | null = null;
    let scopeChannel: Channel | null = null;
    let scope: PermissionScope = guildScope();
    if (op.parent !== undefined) {
      if (op.type === "category") return fail("A category can't have a parent");
      if (isRef(op.parent)) {
        const info = ctx.refs.get(refName(op.parent));
        if (!info || info.entity !== "channel" || !info.isCategory) return fail(`${op.parent} is not a category created earlier in this batch`);
        parent = op.parent;
        parentLabel = info.name;
        if (info.parentId) {
          scopeChannel = (guild.channels.cache.get(info.parentId) as Channel | undefined) ?? null;
          scope = channelScope(info.parentId);
        }
      } else {
        const cat = guild.channels.cache.get(op.parent);
        if (!cat || cat.type !== ChannelType.GuildCategory) return fail(`${op.parent} is not a category`);
        parent = cat.id;
        parentLabel = cat.name;
        parentChannel = cat as Channel;
        scopeChannel = parentChannel;
        scope = channelScope(cat.id);
      }
    }

    const overwrites: PlannedCreateOverwrite[] = [];
    const map: OverwriteMap = {};
    const noEffect: Warning[] = [];
    for (const spec of op.overwrites ?? []) {
      const badFlag = invalidFlag(spec.flags);
      if (badFlag) return fail(badFlag);
      const target = await resolveTarget(ctx, spec.target, true);
      if (typeof target === "string") return fail(target);
      if (map[target.id]) return fail(`Duplicate overwrite target ${target.id}`);
      const bits = applyFlags(NO_BITS, spec.flags);
      if (isEmpty(bits)) continue;
      map[target.id] = toState(target.type, bits);
      overwrites.push({ id: target.id, ...map[target.id] });
      noEffect.push(...noEffectWarning(guild, target));
    }
    const type = CREATE_TYPES[op.type];
    const bits = allBits(map);
    const need: PermissionFlag[] = bits ? ["ManageChannels", "ManageRoles"] : ["ManageChannels"];
    const error =
      botMissingError(permsIn(me, scopeChannel), scopeNeeds(scopeChannel, need), where(scopeChannel)) ??
      botCreateBitsError(guild, me, bits) ??
      createLockoutError(guild, me, type, parentChannel, map, op.name);
    if (error) return fail(error);

    const settings: string[] = [`Type: ${op.type}`];
    if (op.topic !== undefined) settings.push(`Topic: ${md(op.topic)}`);
    if (op.slowmodeSeconds !== undefined) settings.push(`Slowmode: ${op.slowmodeSeconds}s`);
    if (op.nsfw !== undefined) settings.push(`Age-restricted: ${op.nsfw ? "on" : "off"}`);
    const label = `the new #${md(op.name)}`;
    const warnings = [...createWarnings(guild, ctx, map, label), ...noEffect];
    if (parentChannel && overwrites.length) {
      const everyoneBase = guild.roles.everyone.permissions.bitfield;
      const parentMap = overwriteMapOf(parentChannel.permissionOverwrites.cache);
      if (!everyoneCanView(everyoneBase, guild.id, parentMap) && everyoneCanView(everyoneBase, guild.id, map)) {
        warnings.push({
          kind: "private_to_public",
          text: `${label} is visible to everyone even though ${md(parentLabel)} is private: explicit overwrites replace the category's`,
        });
      }
    }

    const kind = op.type === "text" ? "" : op.type === "category" ? "category " : `${op.type} channel `;
    const snapshot: CreateSnapshot = { parent, overwrites };
    return {
      index,
      op,
      summary: `**Create ${kind}#${md(op.name)}**${parentLabel ? ` in ${md(parentLabel)}` : ""}`,
      detail: [{ kind: "text", text: settings.join("\n") }, ...newChannelDiffs(guild, ctx, map)],
      required: [{ scope, permissions: need }, ...adminIfManageRoles(bits)],
      toggled: toggledFor(scope, bits),
      warnings,
      snapshot,
    };
  },
  async apply(ctx, prepared) {
    const { guild, me } = ctx;
    const op = prepared.op as ChannelCreateOp;
    const snap = prepared.snapshot as CreateSnapshot;
    const parentId = snap.parent === null ? null : ctx.resolve(snap.parent);
    const parent = parentId ? await fetchChannel(guild, parentId) : null;
    const overwrites = snap.overwrites.map((o) => ({ id: ctx.resolve(o.id), type: o.type, allow: BigInt(o.allow), deny: BigInt(o.deny) }));
    let bits = 0n;
    for (const o of overwrites) bits |= o.allow | o.deny;
    const error =
      botMissingError(permsIn(me, parent), scopeNeeds(parent, bits ? ["ManageChannels", "ManageRoles"] : ["ManageChannels"]), where(parent)) ??
      botCreateBitsError(guild, me, bits) ??
      createLockoutError(guild, me, CREATE_TYPES[op.type], parent, createdMap(overwrites), op.name);
    if (error) throw new Error(error);
    const created = await guild.channels.create({
      name: op.name,
      type: CREATE_TYPES[op.type] as ChannelType.GuildText,
      parent: parentId,
      topic: op.topic,
      rateLimitPerUser: op.slowmodeSeconds,
      nsfw: op.nsfw,
      permissionOverwrites: overwrites.length ? overwrites : undefined,
      reason: ctx.reason,
    });
    return { createdId: created.id };
  },
};

// ── channel.edit ────────────────────────────────────────────────────────────

type EditKey = Exclude<keyof ChannelEditOp, "kind" | "channel">;

interface EditField {
  label: string;
  /** discord.js edit option name. */
  option: string;
  read(ch: Channel): unknown;
  types: ChannelType[];
  format(value: unknown): string;
  toOption?(value: unknown): unknown;
}

const SLOWMODE_TYPES = [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildForum, ChannelType.GuildMedia];
const THREAD_PARENT_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia];
const ALL_EDIT_TYPES = [...TEXT_SORT, ...VOICE_SORT, ChannelType.GuildCategory];

const seconds = (v: unknown) => `${v ?? 0}s`;
const onOff = (v: unknown) => (v ? "on" : "off");
const minutes = (v: unknown) => (v == null ? "default" : `${v} min`);
const plain = (v: unknown) => (v == null || v === "" ? "(none)" : String(v));

const EDIT_FIELDS: Record<EditKey, EditField> = {
  name: { label: "Name", option: "name", read: (c) => c.name, types: ALL_EDIT_TYPES, format: (v) => `#${v}` },
  topic: { label: "Topic", option: "topic", read: (c) => prop<string | null>(c, "topic") ?? null, types: THREAD_PARENT_TYPES, format: plain },
  slowmodeSeconds: { label: "Slowmode", option: "rateLimitPerUser", read: (c) => prop<number>(c, "rateLimitPerUser") ?? 0, types: SLOWMODE_TYPES, format: seconds },
  nsfw: { label: "Age-restricted", option: "nsfw", read: (c) => prop<boolean>(c, "nsfw") ?? false, types: [...TEXT_SORT, ...VOICE_SORT], format: onOff },
  bitrate: { label: "Bitrate", option: "bitrate", read: (c) => prop<number>(c, "bitrate") ?? null, types: VOICE_SORT, format: (v) => `${Number(v) / 1000} kbps` },
  userLimit: { label: "User limit", option: "userLimit", read: (c) => prop<number>(c, "userLimit") ?? 0, types: VOICE_SORT, format: (v) => (v ? String(v) : "unlimited") },
  defaultAutoArchiveMinutes: {
    label: "Default thread archive", option: "defaultAutoArchiveDuration",
    read: (c) => prop<number | null>(c, "defaultAutoArchiveDuration") ?? null, types: THREAD_PARENT_TYPES, format: minutes,
  },
  defaultThreadSlowmodeSeconds: {
    label: "Default thread slowmode", option: "defaultThreadRateLimitPerUser",
    read: (c) => prop<number | null>(c, "defaultThreadRateLimitPerUser") ?? null, types: THREAD_PARENT_TYPES, format: seconds,
  },
  type: {
    label: "Type", option: "type",
    read: (c) => (c.type === ChannelType.GuildAnnouncement ? "announcement" : c.type === ChannelType.GuildText ? "text" : String(c.type)),
    types: [ChannelType.GuildText, ChannelType.GuildAnnouncement], format: plain,
    toOption: (v) => (v === "announcement" ? ChannelType.GuildAnnouncement : ChannelType.GuildText),
  },
};

function validateEdit(op: ChannelEditOp, topicMax: number): string | null {
  if (op.name !== undefined) {
    const invalidName = nameError(op.name);
    if (invalidName) return invalidName;
  }
  if (op.topic !== undefined && op.topic.length > topicMax) return `Topics are limited to ${topicMax} characters here`;
  if (op.slowmodeSeconds !== undefined && !intIn(op.slowmodeSeconds, 0, 21600)) return "slowmodeSeconds must be a whole number 0–21600";
  if (op.defaultThreadSlowmodeSeconds !== undefined && !intIn(op.defaultThreadSlowmodeSeconds, 0, 21600)) {
    return "defaultThreadSlowmodeSeconds must be a whole number 0–21600";
  }
  if (op.bitrate !== undefined && !intIn(op.bitrate, 8000, 384000)) return "bitrate must be a whole number 8000–384000";
  if (op.userLimit !== undefined && !intIn(op.userLimit, 0, 10000)) return "userLimit is out of range";
  if (op.defaultAutoArchiveMinutes !== undefined && ![60, 1440, 4320, 10080].includes(op.defaultAutoArchiveMinutes)) {
    return "defaultAutoArchiveMinutes must be 60, 1440, 4320 or 10080";
  }
  return null;
}

interface EditSnapshot {
  channelId: string;
  fields: Partial<Record<EditKey, unknown>>;
}

function editBotError(me: GuildMember, ch: Channel): string | null {
  const need: PermissionFlag[] = isVoiceLike(ch) ? ["ViewChannel", "ManageChannels", "Connect"] : ["ViewChannel", "ManageChannels"];
  return botMissingError(permsIn(me, ch), need, where(ch));
}

const channelEdit: OpHandler<"channel.edit"> = {
  kinds: ["channel.edit"],
  async prepare(ctx, op: ChannelEditOp, index): Promise<PrepareResult> {
    const { guild, me } = ctx;
    const ch = existingChannel(guild, op.channel);
    if (typeof ch === "string") return fail(ch);
    const invalid = validateEdit(op, ch.type === ChannelType.GuildForum || ch.type === ChannelType.GuildMedia ? 4096 : 1024);
    if (invalid) return fail(invalid);
    if (op.type === "announcement" && ch.type !== ChannelType.GuildAnnouncement && !guild.features.includes("NEWS")) {
      return fail("Announcement channels need a Community server");
    }

    const fields: EditSnapshot["fields"] = {};
    const lines: string[] = [];
    const changed: EditKey[] = [];
    for (const key of Object.keys(EDIT_FIELDS) as EditKey[]) {
      const value = op[key];
      if (value === undefined) continue;
      const field = EDIT_FIELDS[key];
      if (!field.types.includes(ch.type)) return fail(`${field.label} can't be set on <#${ch.id}>`);
      const current = field.read(ch);
      fields[key] = current;
      if (current === value) continue;
      changed.push(key);
      lines.push(`${field.label}: ${md(field.format(current))} → ${md(field.format(value))}`);
    }
    if (!changed.length) return fail(`No change: <#${ch.id}> already has those settings`);
    const error = editBotError(me, ch);
    if (error) return fail(error);

    const summary =
      changed.length === 1 && changed[0] === "name"
        ? `**Rename <#${ch.id}>** to #${md(op.name ?? "")}`
        : `**Edit <#${ch.id}>**: ${changed.map((k) => EDIT_FIELDS[k].label.toLowerCase()).join(", ")}`;
    const snapshot: EditSnapshot = { channelId: ch.id, fields };
    return {
      index,
      op,
      summary,
      detail: [{ kind: "text", text: lines.join("\n") }],
      required: [{ scope: channelScope(ch.id), permissions: ["ManageChannels"] }],
      toggled: [],
      warnings: [],
      snapshot,
    };
  },
  async apply(ctx, prepared) {
    const op = prepared.op as ChannelEditOp;
    const snap = prepared.snapshot as EditSnapshot;
    const ch = await fetchChannel(ctx.guild, snap.channelId);
    const options: Record<string, unknown> = { reason: ctx.reason };
    for (const [key, before] of Object.entries(snap.fields) as [EditKey, unknown][]) {
      const field = EDIT_FIELDS[key];
      if (field.read(ch) !== before) throw new DriftError(`#${md(ch.name)}'s ${field.label.toLowerCase()} changed since this was proposed`);
      const value = op[key];
      if (value === before) continue;
      options[field.option] = field.toOption ? field.toOption(value) : value;
    }
    const error = editBotError(ctx.me, ch);
    if (error) throw new Error(error);
    await (ch as unknown as Editable).edit(options);
    return {};
  },
};

// ── channel.forumTags ───────────────────────────────────────────────────────

interface TagState {
  id: string;
  name: string;
  moderated: boolean;
  emoji: { id: string | null; name: string | null } | null;
}

interface ForumTagsSnapshot {
  channelId: string;
  tags: TagState[];
}

const MAX_TAGS = 20;

function readTags(ch: Channel): TagState[] {
  const tags = prop<{ id: string; name: string; moderated: boolean; emoji: { id: string | null; name: string | null } | null }[]>(ch, "availableTags") ?? [];
  return tags.map((t) => ({
    id: t.id,
    name: t.name,
    moderated: !!t.moderated,
    emoji: t.emoji ? { id: t.emoji.id ?? null, name: t.emoji.name ?? null } : null,
  }));
}

function parseTagEmoji(emoji: string | undefined): { id: string | null; name: string | null } | null {
  if (!emoji) return null;
  const custom = /^<a?:\w+:(\d+)>$/.exec(emoji);
  if (custom) return { id: custom[1], name: null };
  if (/^\d+$/.test(emoji)) return { id: emoji, name: null };
  return { id: null, name: emoji };
}

const CUSTOM_EMOJI = /^<a?:\w+:\d+>$/;

function tagEmojiLabel(emoji: string): string {
  return CUSTOM_EMOJI.test(emoji) ? emoji : md(emoji);
}

function sameTags(a: TagState[], b: TagState[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const channelForumTags: OpHandler<"channel.forumTags"> = {
  kinds: ["channel.forumTags"],
  async prepare(ctx, op: ChannelForumTagsOp, index): Promise<PrepareResult> {
    const { guild, me } = ctx;
    const ch = existingChannel(guild, op.channel, "channel", "tags can only be added to an existing forum; do it in a later batch");
    if (typeof ch === "string") return fail(ch);
    if (ch.type !== ChannelType.GuildForum && ch.type !== ChannelType.GuildMedia) return fail(`<#${ch.id}> is not a forum channel`);
    const tags = readTags(ch);
    const adds = op.add ?? [];
    const renames = op.rename ?? [];
    if (!adds.length && !renames.length) return fail("Nothing to change: give add or rename");
    if (tags.length + adds.length > MAX_TAGS) return fail(`Forum channels can have at most ${MAX_TAGS} tags`);

    if (new Set(renames.map((r) => r.tagId)).size !== renames.length) return fail("Each tag can only be renamed once");
    if ([...adds.map((a) => a.name), ...renames.map((r) => r.name)].some(hasControlChars)) {
      return fail("Tag names can't contain line breaks or null characters");
    }

    const names = new Map(tags.map((t) => [t.id, t.name]));
    const lines: string[] = [];
    let renamed = 0;
    for (const r of renames) {
      const old = names.get(r.tagId);
      if (old === undefined) return fail(`Unknown tag ${r.tagId} in <#${ch.id}>`);
      if (old === r.name) continue;
      renamed++;
      names.set(r.tagId, r.name);
      lines.push(`Rename tag: ${md(old)} → ${md(r.name)}`);
    }
    if (!adds.length && !renamed) return fail(`No change: those tags already have those names in <#${ch.id}>`);
    const all = [...names.values(), ...adds.map((a) => a.name)];
    if (all.some((n) => !n.length || n.length > 20)) return fail("Tag names must be 1–20 characters");
    if (new Set(all.map((n) => n.toLowerCase())).size !== all.length) return fail("Tag names must be unique");
    for (const a of adds) lines.push(`Add tag: ${a.emoji ? `${tagEmojiLabel(a.emoji)} ` : ""}${md(a.name)}${a.moderated ? " (mods only)" : ""}`);
    const error = botMissingError(permsIn(me, ch), ["ViewChannel", "ManageChannels"], where(ch));
    if (error) return fail(error);

    const parts: string[] = [];
    if (adds.length) parts.push(`add ${adds.map((a) => `"${md(a.name)}"`).join(", ")}`);
    if (renamed) parts.push(`rename ${renamed} tag${renamed === 1 ? "" : "s"}`);
    const snapshot: ForumTagsSnapshot = { channelId: ch.id, tags };
    return {
      index,
      op,
      summary: `**Edit tags in <#${ch.id}>**: ${parts.join("; ")}`,
      detail: [{ kind: "text", text: lines.join("\n") }],
      required: [{ scope: channelScope(ch.id), permissions: ["ManageChannels"] }],
      toggled: [],
      warnings: [],
      snapshot,
    };
  },
  async apply(ctx, prepared) {
    const op = prepared.op as ChannelForumTagsOp;
    const snap = prepared.snapshot as ForumTagsSnapshot;
    const ch = await fetchChannel(ctx.guild, snap.channelId);
    if (!sameTags(readTags(ch), snap.tags)) throw new DriftError(`#${md(ch.name)}'s tags changed since this was proposed`);
    const error = botMissingError(permsIn(ctx.me, ch), ["ViewChannel", "ManageChannels"], where(ch));
    if (error) throw new Error(error);
    const renamed = new Map((op.rename ?? []).map((r) => [r.tagId, r.name]));
    const availableTags = [
      ...snap.tags.map((t) => ({ ...t, name: renamed.get(t.id) ?? t.name })),
      ...(op.add ?? []).map((a) => ({ name: a.name, moderated: !!a.moderated, emoji: parseTagEmoji(a.emoji) })),
    ];
    await (ch as unknown as Editable).edit({ availableTags, reason: ctx.reason });
    return {};
  },
};

export const channelHandlers: OpHandler[] = [
  channelCreate,
  channelEdit,
  channelForumTags,
  channelMove,
  channelSync,
  channelClone,
  overwriteSet,
  overwriteClear,
  channelLock,
] as OpHandler[];

