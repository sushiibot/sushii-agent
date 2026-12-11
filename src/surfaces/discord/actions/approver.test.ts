import { describe, expect, test } from "bun:test";
import { ChannelType, PermissionsBitField, type Guild, type PermissionResolvable } from "discord.js";
import type { PermissionFlag } from "../../../core/tools/serverActions/ops.ts";
import { checkApprover } from "./approver.ts";
import type { PreparedBatch, PreparedOp, RequiredPermission, ToggledPermissions } from "./types.ts";

interface MemberSpec {
  /** Live permissions of the member's role, as `guild.roles.fetch()` returns them. */
  perms?: PermissionFlag[];
  /** What the role cache holds before any fetch. */
  stalePerms?: PermissionFlag[];
  channelPerms?: Record<string, PermissionFlag[]>;
  timedOutUntil?: number | null;
  highestPosition?: number;
}

interface GuildSpec {
  ownerId?: string;
  member?: MemberSpec | null;
  channels?: Record<string, ChannelType>;
  roles?: Record<string, number>;
  rolesFetchFails?: boolean;
}

const USER = "42";
const GUILD_ID = "100";
const MEMBER_ROLE = "m1";

function bits(flags: PermissionFlag[] | undefined): PermissionsBitField {
  return new PermissionsBitField((flags ?? []) as PermissionResolvable);
}

type FakeRole = { id: string; position: number; permissions: PermissionsBitField };

function makeGuild(spec: GuildSpec): { guild: Guild; fetches: string[] } {
  const fetches: string[] = [];
  const m = spec.member ?? {};
  const roleCache = new Map<string, FakeRole>([
    [GUILD_ID, { id: GUILD_ID, position: 0, permissions: bits([]) }],
    [MEMBER_ROLE, { id: MEMBER_ROLE, position: m.highestPosition ?? 0, permissions: bits(m.stalePerms) }],
  ]);
  // Mirrors GuildMember.permissions: derived from the cached roles at access time.
  const memberPerms = () => {
    const p = roleCache.get(MEMBER_ROLE)?.permissions ?? bits([]);
    return p.has("Administrator") ? new PermissionsBitField(PermissionsBitField.All) : p;
  };
  const member = spec.member === null ? null : {
    id: USER,
    get permissions() {
      return memberPerms();
    },
    permissionsIn: (channel: { id: string }) => {
      const base = memberPerms();
      if (base.has("Administrator")) return base;
      return m.channelPerms?.[channel.id] ? bits(m.channelPerms[channel.id]) : base;
    },
    communicationDisabledUntilTimestamp: m.timedOutUntil ?? null,
    isCommunicationDisabled: () => (m.timedOutUntil ?? 0) > Date.now(),
    roles: { highest: { comparePositionTo: (role: { position: number }) => (roleCache.get(MEMBER_ROLE)?.position ?? 0) - role.position } },
  };
  const guild = {
    id: GUILD_ID,
    ownerId: spec.ownerId ?? "1",
    members: {
      fetch: async (opts: { user: string; force: boolean }) => {
        fetches.push(`member:${opts.user}:${opts.force}`);
        if (!member) throw new Error("Unknown Member");
        return member;
      },
    },
    channels: {
      fetch: async (id: string, opts: { force: boolean }) => {
        fetches.push(`channel:${id}:${opts.force}`);
        const type = spec.channels?.[id];
        if (type === undefined) throw new Error("Unknown Channel");
        return { id, type };
      },
    },
    roles: {
      cache: roleCache,
      fetch: async () => {
        fetches.push("roles");
        if (spec.rolesFetchFails) throw new Error("Missing Access");
        roleCache.clear();
        roleCache.set(GUILD_ID, { id: GUILD_ID, position: 0, permissions: bits([]) });
        roleCache.set(MEMBER_ROLE, { id: MEMBER_ROLE, position: m.highestPosition ?? 0, permissions: bits(m.perms) });
        for (const [id, position] of Object.entries(spec.roles ?? {})) roleCache.set(id, { id, position, permissions: bits([]) });
        return new Map(roleCache);
      },
    },
  };
  return { guild: guild as unknown as Guild, fetches };
}

function batchOf(opts: { required?: RequiredPermission[]; toggled?: ToggledPermissions[]; roleIds?: string[] }): PreparedBatch {
  const op: PreparedOp = {
    index: 0,
    op: { kind: "role.edit", role: "5" },
    summary: "x",
    detail: [],
    required: opts.required ?? [],
    toggled: opts.toggled ?? [],
    hierarchy: opts.roleIds ? { roleIds: opts.roleIds } : undefined,
    warnings: [],
    dependsOn: [],
    snapshot: null,
  };
  return { ops: [op], required: opts.required ?? [], warnings: [], preparedAt: 0 };
}

const guildScope = { kind: "guild" } as const;
const chScope = (channelId: string) => ({ kind: "channel", channelId }) as const;

describe("checkApprover", () => {
  test("not_member when the fetch fails, and it force-fetches", async () => {
    const { guild, fetches } = makeGuild({ member: null });
    expect(await checkApprover(guild, USER, batchOf({}))).toEqual({ ok: false, reason: { kind: "not_member" } });
    expect(fetches).toEqual([`member:${USER}:true`]);
  });

  test("the owner bypasses everything, including hierarchy and time-out", async () => {
    const { guild } = makeGuild({ ownerId: USER, member: { perms: [], timedOutUntil: Date.now() + 60_000, highestPosition: 0 }, roles: { "5": 10 } });
    const batch = batchOf({ required: [{ scope: guildScope, permissions: ["ManageRoles"] }], toggled: [{ scope: guildScope, bits: ["BanMembers"] }], roleIds: ["5"] });
    expect(await checkApprover(guild, USER, batch)).toEqual({ ok: true });
  });

  test("timed_out unless Administrator", async () => {
    const until = Date.now() + 60_000;
    const { guild } = makeGuild({ member: { perms: ["ManageRoles"], timedOutUntil: until } });
    expect(await checkApprover(guild, USER, batchOf({}))).toEqual({ ok: false, reason: { kind: "timed_out", until } });
    const admin = makeGuild({ member: { perms: ["Administrator"], timedOutUntil: until } });
    expect(await checkApprover(admin.guild, USER, batchOf({}))).toEqual({ ok: true });
  });

  test("missing_permissions per scope, adding ViewChannel and Connect for voice channels", async () => {
    const { guild, fetches } = makeGuild({
      member: { perms: ["ManageChannels"], channelPerms: { "7": ["ManageChannels"], "8": ["ManageChannels", "ViewChannel"] } },
      channels: { "7": ChannelType.GuildText, "8": ChannelType.GuildVoice },
    });
    const required: RequiredPermission[] = [
      { scope: guildScope, permissions: ["ManageChannels", "ManageRoles"] },
      { scope: chScope("7"), permissions: ["ManageChannels"] },
      { scope: chScope("8"), permissions: ["ManageChannels"] },
    ];
    expect(await checkApprover(guild, USER, batchOf({ required }))).toEqual({
      ok: false,
      reason: {
        kind: "missing_permissions",
        missing: [
          { scope: guildScope, permissions: ["ManageRoles"] },
          { scope: chScope("7"), permissions: ["ViewChannel"] },
          { scope: chScope("8"), permissions: ["Connect"] },
        ],
      },
    });
    expect(fetches).toContain("channel:7:true");
  });

  test("a channel that can't be fetched fails closed", async () => {
    const { guild } = makeGuild({ member: { perms: ["ManageChannels", "ViewChannel"] } });
    const r = await checkApprover(guild, USER, batchOf({ required: [{ scope: chScope("404"), permissions: ["ManageChannels"] }] }));
    expect(r).toEqual({ ok: false, reason: { kind: "missing_permissions", missing: [{ scope: chScope("404"), permissions: ["ManageChannels", "ViewChannel"] }] } });
  });

  test("cannot_grant lists toggled bits the approver lacks", async () => {
    const { guild } = makeGuild({ member: { perms: ["ManageRoles", "KickMembers"] } });
    const batch = batchOf({
      required: [{ scope: guildScope, permissions: ["ManageRoles"] }],
      toggled: [{ scope: guildScope, bits: ["KickMembers", "BanMembers", "MentionEveryone"] }],
    });
    expect(await checkApprover(guild, USER, batch)).toEqual({ ok: false, reason: { kind: "cannot_grant", bits: ["BanMembers", "MentionEveryone"] } });
  });

  test("toggled bits in a channel scope use channel permissions", async () => {
    const { guild } = makeGuild({ member: { perms: ["ManageRoles"], channelPerms: { "7": ["ManageRoles", "ViewChannel", "SendMessages"] } }, channels: { "7": ChannelType.GuildText } });
    const ok = batchOf({ toggled: [{ scope: chScope("7"), bits: ["SendMessages"] }] });
    expect(await checkApprover(guild, USER, ok)).toEqual({ ok: true });
    const bad = batchOf({ toggled: [{ scope: chScope("7"), bits: ["AttachFiles"] }] });
    expect(await checkApprover(guild, USER, bad)).toEqual({ ok: false, reason: { kind: "cannot_grant", bits: ["AttachFiles"] } });
  });

  test("role_too_low when the target role is not strictly below the approver's highest role", async () => {
    const { guild, fetches } = makeGuild({ member: { perms: ["ManageRoles"], highestPosition: 5 }, roles: { "3": 3, "5": 5 } });
    expect(await checkApprover(guild, USER, batchOf({ roleIds: ["3"] }))).toEqual({ ok: true });
    expect(await checkApprover(guild, USER, batchOf({ roleIds: ["3", "5"] }))).toEqual({ ok: false, reason: { kind: "role_too_low", roleId: "5" } });
    expect(fetches).toContain("roles");
  });

  test("a role that no longer exists is role_too_low", async () => {
    const { guild } = makeGuild({ member: { perms: ["ManageRoles"], highestPosition: 5 }, roles: {} });
    expect(await checkApprover(guild, USER, batchOf({ roleIds: ["9"] }))).toEqual({ ok: false, reason: { kind: "role_too_low", roleId: "9" } });
  });

  test("Administrator bypasses permission bits but not hierarchy", async () => {
    const { guild } = makeGuild({ member: { perms: ["Administrator"], highestPosition: 2 }, roles: { "3": 3 } });
    const batch = batchOf({
      required: [{ scope: guildScope, permissions: ["ManageRoles"] }],
      toggled: [{ scope: guildScope, bits: ["BanMembers"] }],
    });
    expect(await checkApprover(guild, USER, batch)).toEqual({ ok: true });
    expect(await checkApprover(guild, USER, { ...batch, ops: [{ ...batch.ops[0]!, hierarchy: { roleIds: ["3"] } }] })).toEqual({
      ok: false,
      reason: { kind: "role_too_low", roleId: "3" },
    });
  });

  test("a ref in hierarchy needs a role above @everyone", async () => {
    const { guild } = makeGuild({ member: { perms: ["ManageRoles"], highestPosition: 5 }, roles: { "3": 3 } });
    expect(await checkApprover(guild, USER, batchOf({ roleIds: ["$ref:new", "3"] }))).toEqual({ ok: true });
    const low = makeGuild({ member: { perms: ["Administrator"], highestPosition: 0 } });
    expect(await checkApprover(low.guild, USER, batchOf({ roleIds: ["$ref:new"] }))).toEqual({ ok: false, reason: { kind: "role_too_low", roleId: "$ref:new" } });
  });

  test("permissions come from freshly fetched roles, not the stale cache", async () => {
    const { guild, fetches } = makeGuild({ member: { stalePerms: ["Administrator"], perms: [] } });
    const batch = batchOf({ required: [{ scope: guildScope, permissions: ["ManageRoles"] }] });
    expect(await checkApprover(guild, USER, batch)).toEqual({ ok: false, reason: { kind: "missing_permissions", missing: [{ scope: guildScope, permissions: ["ManageRoles"] }] } });
    expect(fetches).toEqual([`member:${USER}:true`, "roles"]);
    const promoted = makeGuild({ member: { stalePerms: [], perms: ["ManageRoles"] } });
    expect(await checkApprover(promoted.guild, USER, batch)).toEqual({ ok: true });
  });

  test("a failed role fetch fails closed", async () => {
    const { guild } = makeGuild({ member: { stalePerms: ["Administrator"], perms: ["Administrator"] }, rolesFetchFails: true });
    const required: RequiredPermission[] = [{ scope: guildScope, permissions: ["ManageRoles"] }];
    expect(await checkApprover(guild, USER, batchOf({ required }))).toEqual({ ok: false, reason: { kind: "missing_permissions", missing: required } });
  });

  test("toggled channel scopes need ViewChannel, and Connect for voice", async () => {
    const { guild } = makeGuild({
      member: { perms: ["ManageRoles", "SendMessages", "Speak"], channelPerms: { "7": ["SendMessages"], "8": ["Speak", "ViewChannel"] } },
      channels: { "7": ChannelType.GuildText, "8": ChannelType.GuildStageVoice },
    });
    const batch = batchOf({ toggled: [{ scope: chScope("7"), bits: ["SendMessages"] }, { scope: chScope("8"), bits: ["Speak"] }] });
    expect(await checkApprover(guild, USER, batch)).toEqual({
      ok: false,
      reason: { kind: "missing_permissions", missing: [{ scope: chScope("7"), permissions: ["ViewChannel"] }, { scope: chScope("8"), permissions: ["Connect"] }] },
    });
  });
});
