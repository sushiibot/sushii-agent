import { OverwriteType, PermissionFlagsBits } from "discord.js";
import { PERMISSION_FLAGS, type OverwriteSetting, type PermissionFlag } from "../../../../core/tools/serverActions/ops.ts";

export interface OverwriteState {
  type: OverwriteType;
  allow: string;
  deny: string;
}

export type OverwriteMap = Record<string, OverwriteState>;

export interface Bits {
  allow: bigint;
  deny: bigint;
}

export const NO_BITS: Bits = { allow: 0n, deny: 0n };

export function flagBit(flag: PermissionFlag): bigint {
  return PermissionFlagsBits[flag];
}

export function flagsToBits(flags: readonly PermissionFlag[]): bigint {
  let bits = 0n;
  for (const f of flags) bits |= flagBit(f);
  return bits;
}

export function bitsToFlags(bits: bigint): PermissionFlag[] {
  return PERMISSION_FLAGS.filter((f) => (bits & flagBit(f)) !== 0n);
}

export function toBits(state: OverwriteState | undefined | null): Bits {
  return state ? { allow: BigInt(state.allow), deny: BigInt(state.deny) } : NO_BITS;
}

export function toState(type: OverwriteType, bits: Bits): OverwriteState {
  return { type, allow: bits.allow.toString(), deny: bits.deny.toString() };
}

export function isEmpty(bits: Bits): boolean {
  return bits.allow === 0n && bits.deny === 0n;
}

export function sameBits(a: Bits, b: Bits): boolean {
  return a.allow === b.allow && a.deny === b.deny;
}

interface CachedOverwrite {
  id: string;
  type: OverwriteType;
  allow: { bitfield: bigint };
  deny: { bitfield: bigint };
}

export function overwriteMapOf(cache: { values(): IterableIterator<CachedOverwrite> }): OverwriteMap {
  const map: OverwriteMap = {};
  for (const ow of cache.values()) {
    map[ow.id] = toState(ow.type, { allow: ow.allow.bitfield, deny: ow.deny.bitfield });
  }
  return map;
}

/** Discord stores no entry for an overwrite with both fields 0, so treat empty as absent. */
export function sameOverwriteMaps(a: OverwriteMap, b: OverwriteMap): boolean {
  const ids = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const id of ids) {
    if (!sameBits(toBits(a[id]), toBits(b[id]))) return false;
  }
  return true;
}

export function applyFlags(before: Bits, flags: Partial<Record<PermissionFlag, OverwriteSetting>>): Bits {
  let { allow, deny } = before;
  for (const [flag, setting] of Object.entries(flags) as [PermissionFlag, OverwriteSetting | undefined][]) {
    if (!setting) continue;
    const bit = flagBit(flag);
    allow &= ~bit;
    deny &= ~bit;
    if (setting === "allow") allow |= bit;
    else if (setting === "deny") deny |= bit;
  }
  return { allow, deny };
}

/** Every bit whose allow or deny state changes; deny→inherit and allow→inherit count. */
export function toggledBits(before: Bits, after: Bits): bigint {
  return (before.allow ^ after.allow) | (before.deny ^ after.deny);
}

export function toggledBetween(before: OverwriteMap, after: OverwriteMap): bigint {
  let bits = 0n;
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    bits |= toggledBits(toBits(before[id]), toBits(after[id]));
  }
  return bits;
}

export function changedTargets(before: OverwriteMap, after: OverwriteMap): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (id) => !sameBits(toBits(before[id]), toBits(after[id])),
  );
}

const LABEL_OVERRIDES: Partial<Record<PermissionFlag, string>> = {
  ManageRoles: "Manage Permissions",
  ManageGuild: "Manage Server",
  ManageGuildExpressions: "Manage Expressions",
  CreateGuildExpressions: "Create Expressions",
  ViewGuildInsights: "View Server Insights",
  SendTTSMessages: "Send Text-to-Speech Messages",
  UseVAD: "Use Voice Activity",
  MentionEveryone: "Mention @everyone, @here and All Roles",
  ModerateMembers: "Timeout Members",
  UseEmbeddedActivities: "Use Activities",
  ViewCreatorMonetizationAnalytics: "View Creator Monetization Analytics",
  UseExternalApps: "Use External Apps",
};

export function humanizeFlag(flag: PermissionFlag): string {
  return LABEL_OVERRIDES[flag] ?? flag.replace(/([a-z])([A-Z])/g, "$1 $2");
}

export function settingOf(bits: Bits, bit: bigint): OverwriteSetting {
  if (bits.allow & bit) return "allow";
  if (bits.deny & bit) return "deny";
  return "inherit";
}

const VERB: Record<OverwriteSetting, string> = { allow: "allow", deny: "deny ", inherit: "inherit" };

/** Diff lines for one target. An explicit old setting is removed with "- "; a new explicit setting
 *  is added with "+ "; a reset to inherit shows as a context line. */
export function overwriteDiffLines(before: Bits, after: Bits): string[] {
  const lines: string[] = [];
  for (const flag of bitsToFlags(toggledBits(before, after))) {
    const bit = flagBit(flag);
    const from = settingOf(before, bit);
    const to = settingOf(after, bit);
    const label = humanizeFlag(flag);
    if (from !== "inherit") lines.push(`- ${VERB[from]} ${label}`);
    lines.push(to === "inherit" ? `  ${VERB.inherit} ${label}` : `+ ${VERB[to]} ${label}`);
  }
  return lines;
}

export const RISKY_FLAGS: readonly PermissionFlag[] = [
  "Administrator", "ManageGuild", "ManageRoles", "ManageChannels", "ManageWebhooks", "ManageMessages",
  "MentionEveryone", "KickMembers", "BanMembers", "ModerateMembers", "ViewAuditLog",
];
const RISKY_BITS = flagsToBits(RISKY_FLAGS);

export function riskyGrants(before: Bits, after: Bits): PermissionFlag[] {
  return bitsToFlags(after.allow & ~before.allow & RISKY_BITS);
}

const VIEW = PermissionFlagsBits.ViewChannel;
const ADMIN = PermissionFlagsBits.Administrator;

/** Whether @everyone can view a channel with these overwrites, given the @everyone role's base
 *  permissions. Only the @everyone overwrite applies to members with no other roles. */
export function everyoneCanView(everyoneBase: bigint, guildId: string, overwrites: OverwriteMap): boolean {
  if (everyoneBase & ADMIN) return true;
  const ow = toBits(overwrites[guildId]);
  let perms = everyoneBase;
  perms &= ~ow.deny;
  perms |= ow.allow;
  return (perms & VIEW) !== 0n;
}

export interface MemberPermInput {
  memberId: string;
  isOwner: boolean;
  /** The member's role ids, including the guild id for @everyone. */
  roleIds: readonly string[];
  /** OR of the member's role permissions (including @everyone). */
  basePermissions: bigint;
  guildId: string;
}

/** Discord's channel permission algorithm, mirroring discord.js `GuildChannel#memberPermissions`. */
export function memberPermissionsWith(input: MemberPermInput, overwrites: OverwriteMap): bigint {
  const all = flagsToBits(PERMISSION_FLAGS);
  if (input.isOwner || input.basePermissions & ADMIN) return all;
  let perms = input.basePermissions;
  const everyone = toBits(overwrites[input.guildId]);
  perms = (perms & ~everyone.deny) | everyone.allow;
  let roleAllow = 0n;
  let roleDeny = 0n;
  for (const id of input.roleIds) {
    if (id === input.guildId) continue;
    const ow = overwrites[id];
    if (ow?.type !== OverwriteType.Role) continue;
    roleAllow |= BigInt(ow.allow);
    roleDeny |= BigInt(ow.deny);
  }
  perms = (perms & ~roleDeny) | roleAllow;
  const member = overwrites[input.memberId];
  if (member?.type === OverwriteType.Member) perms = (perms & ~BigInt(member.deny)) | BigInt(member.allow);
  return perms;
}
