import { ChannelType, type Guild, type GuildBasedChannel, type GuildMember } from "discord.js";
import { isRef, REF_ENTITY_BY_KIND, REF_PREFIX, type Op, type RoleEditOp } from "../../../core/tools/serverActions/ops.ts";
import { HANDLERS, handlerFor } from "./handlers/index.ts";
import { roleEditLockoutError } from "./handlers/roles.ts";
import type {
  OpHandler,
  PermissionScope,
  PrepareContext,
  PreparedBatch,
  PreparedOp,
  RefInfo,
  RequiredPermission,
  Warning,
} from "./types.ts";

const MAX_ERRORS = 20;
const REF_NAME = /^[A-Za-z0-9_-]{1,64}$/;

type RefEntity = RefInfo["entity"];

interface RefUse {
  field: string;
  value: string;
  entity: RefEntity | "member";
  category?: boolean;
}

export type PrepareResult = { ok: true; batch: PreparedBatch } | { ok: false; errors: string[] };

function opTag(index: number, op: Op): string {
  return `op ${index + 1} (${op.kind})`;
}

function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, " ").trim();
}

function capErrors(errors: string[]): string[] {
  const lines = errors.map(oneLine);
  if (lines.length <= MAX_ERRORS) return lines;
  return [...lines.slice(0, MAX_ERRORS - 1), `…and ${lines.length - (MAX_ERRORS - 1)} more errors`];
}

/** Fields whose entity type is fixed by the op schema. */
export function typedRefUses(op: Op): RefUse[] {
  const uses: RefUse[] = [];
  const add = (field: string, value: string | null | undefined, entity: RefUse["entity"], category?: boolean) => {
    if (typeof value === "string") uses.push({ field, value, entity, category });
  };
  const addAll = (field: string, values: (string | null | undefined)[] | undefined, entity: RefEntity) => {
    values?.forEach((v, i) => add(`${field}[${i}]`, v, entity));
  };
  const addTarget = (field: string, target: { type: string; id: string } | undefined) => {
    if (!target) return;
    if (target.type === "role") add(field, target.id, "role");
    else add(field, target.id, "member");
  };

  switch (op.kind) {
    case "channel.create":
      add("parent", op.parent, "channel", true);
      op.overwrites?.forEach((o, i) => addTarget(`overwrites[${i}].target.id`, o.target));
      break;
    case "channel.edit":
    case "channel.forumTags":
    case "channel.sync":
      add("channel", op.channel, "channel");
      break;
    case "channel.move":
      add("channel", op.channel, "channel");
      add("parent", op.parent, "channel", true);
      add("after", op.after, "channel");
      break;
    case "channel.clone":
      add("source", op.source, "channel");
      break;
    case "overwrite.set":
    case "overwrite.clear":
      add("channel", op.channel, "channel");
      addTarget("target.id", op.target);
      break;
    case "channel.lock":
      add("channel", op.channel, "channel");
      addAll("allowRoles", op.allowRoles, "role");
      break;
    case "role.create":
      add("below", op.below, "role");
      add("above", op.above, "role");
      break;
    case "role.edit":
      add("role", op.role, "role");
      break;
    case "role.move":
      add("role", op.role, "role");
      add("below", op.below, "role");
      add("above", op.above, "role");
      break;
    case "automod.create":
      op.actions.forEach((a, i) => a.type === "send_alert_message" && add(`actions[${i}].channel`, a.channel, "channel"));
      addAll("exemptRoles", op.exemptRoles, "role");
      addAll("exemptChannels", op.exemptChannels, "channel");
      break;
    case "automod.edit":
      add("rule", op.rule, "automodRule");
      op.actions?.forEach((a, i) => a.type === "send_alert_message" && add(`actions[${i}].channel`, a.channel, "channel"));
      addAll("exemptRolesAdd", op.exemptRolesAdd, "role");
      addAll("exemptRolesRemove", op.exemptRolesRemove, "role");
      addAll("exemptChannelsAdd", op.exemptChannelsAdd, "channel");
      addAll("exemptChannelsRemove", op.exemptChannelsRemove, "channel");
      break;
    case "server.edit":
      add("systemChannel", op.systemChannel, "channel");
      add("rulesChannel", op.rulesChannel, "channel");
      add("publicUpdatesChannel", op.publicUpdatesChannel, "channel");
      add("safetyAlertsChannel", op.safetyAlertsChannel, "channel");
      add("afkChannel", op.afkChannel, "channel");
      break;
  }
  return uses;
}

function declaredRef(op: Op): { name: string; entity: RefEntity } | undefined {
  const entity = REF_ENTITY_BY_KIND[op.kind];
  const name = (op as { ref?: string }).ref;
  return entity && typeof name === "string" ? { name, entity } : undefined;
}

function refName(value: string): string {
  return value.slice(REF_PREFIX.length);
}

interface RefGraph {
  infos: (RefInfo | undefined)[];
  displayNames: Map<string, string>;
  dependsOn: number[][];
}

type ChannelLookup = { get(id: string): GuildBasedChannel | null | undefined };

function buildRefGraph(channels: ChannelLookup, ops: Op[]): { ok: true; graph: RefGraph } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const declaredAt = new Map<string, number>();
  for (const [i, op] of ops.entries()) {
    const decl = declaredRef(op);
    if (!decl) continue;
    if (!REF_NAME.test(decl.name)) errors.push(`${opTag(i, op)}: ref name "${oneLine(decl.name)}" must be 1-64 letters, digits, "_" or "-" (no "${REF_PREFIX}" prefix)`);
    else if (declaredAt.has(decl.name)) errors.push(`${opTag(i, op)}: ref "${decl.name}" is already declared by op ${declaredAt.get(decl.name)! + 1}`);
    else declaredAt.set(decl.name, i);
  }

  const infos: (RefInfo | undefined)[] = [];
  const known = new Map<string, RefInfo>();
  const movedChannels = new Set<string>();
  const displayNames = new Map<string, string>();
  const dependsOn: number[][] = [];

  for (const [i, op] of ops.entries()) {
    const deps = new Set<number>();
    const reported = new Set<string>();
    for (const use of typedRefUses(op)) {
      if (!isRef(use.value)) continue;
      const at = declaredAt.get(refName(use.value));
      if (at === undefined || at >= i) {
        if (reported.has(use.value)) continue;
        reported.add(use.value);
        errors.push(
          at === undefined
            ? `${opTag(i, op)}: ${use.value} is not declared by any op`
            : `${opTag(i, op)}: ${use.value} is declared by op ${at + 1}; refs may only point to earlier ops`,
        );
        continue;
      }
      deps.add(at);
      const info = known.get(refName(use.value))!;
      if (info.entity !== use.entity) {
        errors.push(`${opTag(i, op)}: ${use.field} must name a ${use.entity}, but ${use.value} is a ${info.entity}`);
      } else if (use.category && !info.isCategory) {
        errors.push(`${opTag(i, op)}: ${use.field} must name a category, but ${use.value} is not one`);
      }
    }
    // RefInfo.parentId is fixed at declaration, so a later move of the new channel would make it stale.
    if (op.kind === "channel.move" && isRef(op.channel)) {
      errors.push(`${opTag(i, op)}: ${op.channel} is created in this batch; set its parent in its create op instead of moving it`);
    }
    if (op.kind === "channel.move" && !isRef(op.channel)) movedChannels.add(op.channel);
    // A clone lands in the source's live parent, which an earlier move would change after scopes were computed.
    if (op.kind === "channel.clone" && !isRef(op.source) && movedChannels.has(op.source)) {
      errors.push(`${opTag(i, op)}: <#${op.source}> is moved earlier in this batch; clone it in a separate request`);
    }
    dependsOn.push([...deps].sort((a, b) => a - b));

    const decl = declaredRef(op);
    if (decl && declaredAt.get(decl.name) === i) {
      const info: RefInfo = { name: decl.name, entity: decl.entity, opIndex: i };
      if (op.kind === "channel.create") {
        info.isCategory = op.type === "category";
        info.parentId = resolveParentId(op.parent, known);
        displayNames.set(decl.name, oneLine(op.name));
      } else if (op.kind === "channel.clone") {
        const src = op.source;
        if (isRef(src)) {
          const srcInfo = known.get(refName(src));
          info.isCategory = srcInfo?.isCategory;
          info.parentId = srcInfo?.parentId;
          displayNames.set(decl.name, op.name ? oneLine(op.name) : (displayNames.get(refName(src)) ?? decl.name));
        } else {
          const channel = channels.get(src);
          info.isCategory = channel?.type === ChannelType.GuildCategory;
          info.parentId = channel?.parentId ?? undefined;
          displayNames.set(decl.name, oneLine(op.name ?? channel?.name ?? decl.name));
        }
      } else {
        displayNames.set(decl.name, oneLine((op as { name?: string }).name ?? decl.name));
      }
      known.set(decl.name, info);
      infos.push(info);
    } else {
      infos.push(undefined);
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, graph: { infos, displayNames, dependsOn } };
}

function resolveParentId(parent: string | undefined, known: Map<string, RefInfo>): string | undefined {
  if (!parent) return undefined;
  return isRef(parent) ? known.get(refName(parent))?.parentId : parent;
}

function scopeKey(scope: PermissionScope): string {
  return scope.kind === "guild" ? "guild" : `channel:${scope.channelId}`;
}

export function mergeRequired(lists: RequiredPermission[][]): RequiredPermission[] {
  const merged = new Map<string, RequiredPermission>();
  for (const list of lists) {
    for (const req of list) {
      const key = scopeKey(req.scope);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { scope: req.scope, permissions: [...new Set(req.permissions)] });
      } else {
        for (const p of req.permissions) if (!existing.permissions.includes(p)) existing.permissions.push(p);
      }
    }
  }
  return [...merged.values()];
}

function makeLabel(guild: Guild, refs: ReadonlyMap<string, RefInfo>, displayNames: Map<string, string>): PrepareContext["label"] {
  return (ref, entity) => {
    if (isRef(ref)) {
      const name = refName(ref);
      const display = displayNames.get(name) ?? name;
      const info = refs.get(name);
      const kind = info?.entity ?? entity;
      if (kind === "role") return `new @${display}`;
      if (kind === "automodRule") return `new rule "${display}"`;
      return `new #${display}`;
    }
    switch (entity) {
      case "channel":
        return `<#${ref}>`;
      case "role":
        return ref === guild.id ? "@everyone" : `<@&${ref}>`;
      case "member":
        return `<@${ref}>`;
      case "automodRule": {
        const rule = guild.autoModerationRules?.cache.get(ref);
        return rule ? `rule "${rule.name}"` : `rule ${ref}`;
      }
    }
  };
}

// The approver check evaluates scopes against live channels, so a scope must be an existing id.
function hasRefScope(op: Pick<PreparedOp, "required" | "toggled">): boolean {
  return [...op.required, ...op.toggled].some((r) => r.scope.kind === "channel" && isRef(r.scope.channelId));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function prepareBatch(guild: Guild, ops: Op[], handlers: readonly OpHandler[] = HANDLERS): Promise<PrepareResult> {
  if (ops.length === 0) return { ok: false, errors: ["no ops given"] };

  let me: GuildMember;
  let roles: Parameters<typeof roleEditLockoutError>[2];
  let channels: ChannelLookup;
  try {
    me = await guild.members.fetchMe({ force: true });
    roles = await guild.roles.fetch();
    channels = await guild.channels.fetch();
  } catch (err) {
    return { ok: false, errors: [`could not load the server's current state: ${oneLine(errorText(err))}`] };
  }

  const graphResult = buildRefGraph(channels, ops);
  if (!graphResult.ok) return { ok: false, errors: capErrors(graphResult.errors) };
  const { infos, displayNames, dependsOn } = graphResult.graph;

  const errors: string[] = [];
  const prepared: PreparedOp[] = [];
  const refs = new Map<string, RefInfo>();

  for (const [i, op] of ops.entries()) {
    const handler = handlerFor(op.kind, handlers);
    const refsBefore: ReadonlyMap<string, RefInfo> = new Map(refs);
    if (!handler) {
      errors.push(`${opTag(i, op)}: this kind of change is not supported`);
    } else {
      const ctx: PrepareContext = { guild, me, refs: refsBefore, label: makeLabel(guild, refsBefore, displayNames) };
      try {
        const result = await handler.prepare(ctx, op as never, i);
        if ("error" in result) errors.push(`${opTag(i, op)}: ${result.error}`);
        else if (hasRefScope(result)) errors.push(`${opTag(i, op)}: internal error: a permission scope names a channel created in this batch`);
        else prepared.push({ ...result, index: i, dependsOn: dependsOn[i] ?? [] });
      } catch (err) {
        errors.push(`${opTag(i, op)}: ${errorText(err)}`);
      }
    }
    const info = infos[i];
    if (info) refs.set(info.name, info);
  }

  const roleEdits = prepared.filter((p) => p.op.kind === "role.edit");
  const lockout = roleEditLockoutError(guild, me, roles, roleEdits.map((p) => p.op as RoleEditOp));
  if (lockout) {
    const held = new Set<string>([guild.id, ...(me.roles?.cache?.keys() ?? [])]);
    const culprits = roleEdits.filter((p) => {
      const op = p.op as RoleEditOp;
      return held.has(op.role) && op.permissionsRemove?.length;
    });
    errors.push(`${culprits.map((p) => `op ${p.index + 1}`).join(", ")} (role.edit): ${lockout}`);
  }

  if (errors.length) return { ok: false, errors: capErrors(errors) };

  const warnings: Warning[] = prepared.flatMap((p) => p.warnings);
  return {
    ok: true,
    batch: {
      ops: prepared,
      required: mergeRequired(prepared.map((p) => p.required)),
      warnings,
      preparedAt: Date.now(),
    },
  };
}
