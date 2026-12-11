import { ChannelType, PermissionFlagsBits, type Guild, type GuildMember, type PermissionsBitField, type Role } from "discord.js";
import { isRef, type PermissionFlag } from "../../../core/tools/serverActions/ops.ts";
import type { ApproverCheck, PermissionScope, PreparedBatch, RequiredPermission } from "./types.ts";

interface ScopePerms {
  perms: PermissionsBitField | null;
  isVoice: boolean;
}

function scopeKey(scope: PermissionScope): string {
  return scope.kind === "guild" ? "guild" : `channel:${scope.channelId}`;
}

/** `batch.required`, plus an empty entry for every toggled channel scope it doesn't already cover,
 *  so those scopes get the same implicit ViewChannel/Connect check. */
function scopeRequirements(batch: PreparedBatch): RequiredPermission[] {
  const reqs = batch.required.map((r) => ({ scope: r.scope, permissions: [...r.permissions] }));
  const seen = new Set(reqs.map((r) => scopeKey(r.scope)));
  for (const op of batch.ops) {
    for (const t of op.toggled) {
      if (t.scope.kind !== "channel" || seen.has(scopeKey(t.scope))) continue;
      seen.add(scopeKey(t.scope));
      reqs.push({ scope: t.scope, permissions: [] });
    }
  }
  return reqs;
}

export async function checkApprover(guild: Guild, userId: string, batch: PreparedBatch): Promise<ApproverCheck> {
  let member: GuildMember;
  try {
    member = await guild.members.fetch({ user: userId, force: true });
  } catch {
    return { ok: false, reason: { kind: "not_member" } };
  }
  if (!member) return { ok: false, reason: { kind: "not_member" } };
  if (guild.ownerId === userId) return { ok: true };

  // Member permissions and positions are computed from the guild role cache, so refresh it first.
  let liveRoles: Set<string>;
  try {
    liveRoles = new Set((await guild.roles.fetch()).keys());
  } catch {
    const missing = batch.required.length ? batch.required : [{ scope: { kind: "guild" } as const, permissions: ["ManageGuild" as const] }];
    return { ok: false, reason: { kind: "missing_permissions", missing } };
  }

  const isAdmin = member.permissions.has(PermissionFlagsBits.Administrator);

  if (!isAdmin && member.isCommunicationDisabled()) {
    return { ok: false, reason: { kind: "timed_out", until: member.communicationDisabledUntilTimestamp ?? 0 } };
  }

  const scopeCache = new Map<string, ScopePerms>();
  const permsFor = async (scope: PermissionScope): Promise<ScopePerms> => {
    const key = scopeKey(scope);
    const cached = scopeCache.get(key);
    if (cached) return cached;
    let result: ScopePerms;
    if (scope.kind === "guild") {
      result = { perms: member.permissions, isVoice: false };
    } else {
      try {
        const channel = await guild.channels.fetch(scope.channelId, { force: true });
        result = channel
          ? {
              perms: member.permissionsIn(channel),
              isVoice: channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice,
            }
          : { perms: null, isVoice: false };
      } catch {
        result = { perms: null, isVoice: false };
      }
    }
    scopeCache.set(key, result);
    return result;
  };

  const missing: RequiredPermission[] = [];
  for (const req of scopeRequirements(batch)) {
    const { perms, isVoice } = await permsFor(req.scope);
    const needed = new Set<PermissionFlag>(req.permissions);
    if (req.scope.kind === "channel" && !isAdmin) {
      needed.add("ViewChannel");
      if (isVoice) needed.add("Connect");
    }
    const lacking = [...needed].filter((flag) => !perms?.has(PermissionFlagsBits[flag]));
    if (lacking.length) missing.push({ scope: req.scope, permissions: lacking });
  }
  if (missing.length) return { ok: false, reason: { kind: "missing_permissions", missing } };

  if (!isAdmin) {
    const cannot = new Set<PermissionFlag>();
    for (const op of batch.ops) {
      for (const t of op.toggled) {
        const { perms } = await permsFor(t.scope);
        for (const bit of t.bits) if (!perms?.has(PermissionFlagsBits[bit])) cannot.add(bit);
      }
    }
    if (cannot.size) return { ok: false, reason: { kind: "cannot_grant", bits: [...cannot] } };
  }

  const allRoleIds = [...new Set(batch.ops.flatMap((op) => op.hierarchy?.roleIds ?? []))];
  // A role created in this batch has no position yet; it lands somewhere above @everyone, so the
  // approver must at least hold a role there.
  const firstRef = allRoleIds.find(isRef);
  if (firstRef !== undefined) {
    const everyone = guild.roles.cache.get(guild.id);
    if (!everyone || member.roles.highest.comparePositionTo(everyone as Role) <= 0) {
      return { ok: false, reason: { kind: "role_too_low", roleId: firstRef } };
    }
  }
  for (const id of allRoleIds) {
    if (isRef(id)) continue;
    const role = liveRoles.has(id) ? guild.roles.cache.get(id) : undefined;
    if (!role || member.roles.highest.comparePositionTo(role) <= 0) {
      return { ok: false, reason: { kind: "role_too_low", roleId: id } };
    }
  }

  return { ok: true };
}
