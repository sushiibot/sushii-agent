import { describe, expect, mock, test } from "bun:test";
import { ChannelType, Collection, OverwriteType, PermissionFlagsBits as P, PermissionsBitField, Routes } from "discord.js";
import type { Op } from "../../../../core/tools/serverActions/ops.ts";
import { DriftError, PartialError, type ApplyContext, type OpHandler, type PrepareContext, type PreparedOp, type RefInfo } from "../types.ts";
import { buildPositionsBody, channelHandlers } from "./channels.ts";

const GUILD = "100";
const BOT = "900";
const BOT_ROLE = "901";
const STAFF = "200";
const MUTED = "201";
const VIP = "202";

type Ow = { allow?: bigint; deny?: bigint; type?: OverwriteType };

interface StubChannel {
  id: string;
  name: string;
  type: ChannelType;
  parentId: string | null;
  rawPosition: number;
  permissionsLocked: boolean | null;
  permissionOverwrites: { cache: Collection<string, unknown> };
  availableTags?: unknown[];
  topic?: string | null;
  rateLimitPerUser?: number;
  isThread(): boolean;
  edit: ReturnType<typeof mock>;
  clone: ReturnType<typeof mock>;
}

function owCache(ows: Record<string, Ow>): Collection<string, unknown> {
  const c = new Collection<string, unknown>();
  for (const [id, o] of Object.entries(ows)) {
    c.set(id, {
      id,
      type: o.type ?? OverwriteType.Role,
      allow: new PermissionsBitField(o.allow ?? 0n),
      deny: new PermissionsBitField(o.deny ?? 0n),
    });
  }
  return c;
}

function chan(id: string, name: string, opts: Partial<Omit<StubChannel, "permissionOverwrites">> & { ows?: Record<string, Ow> } = {}): StubChannel {
  const { ows, ...rest } = opts;
  return {
    id,
    name,
    type: ChannelType.GuildText,
    parentId: null,
    rawPosition: 0,
    permissionsLocked: null,
    topic: null,
    rateLimitPerUser: 0,
    isThread: () => false,
    edit: mock(async () => ({})),
    clone: mock(async () => ({ id: "777" })),
    ...rest,
    permissionOverwrites: { cache: owCache(ows ?? {}) },
  };
}

const BOT_PERMS = P.ViewChannel | P.ManageChannels | P.ManageRoles | P.SendMessages | P.SendMessagesInThreads |
  P.CreatePublicThreads | P.CreatePrivateThreads | P.AddReactions | P.EmbedLinks | P.AttachFiles | P.Connect;

function setup(channels: StubChannel[], opts: { botPerms?: bigint; everyonePerms?: bigint; inChannel?: Record<string, bigint> } = {}) {
  const cache = new Collection<string, StubChannel>(channels.map((c) => [c.id, c]));
  const rest = {
    put: mock(async (..._args: unknown[]) => undefined),
    delete: mock(async (..._args: unknown[]) => undefined),
    patch: mock(async (..._args: unknown[]) => undefined),
  };
  const everyone = { id: GUILD, name: "@everyone", permissions: new PermissionsBitField(opts.everyonePerms ?? P.ViewChannel | P.SendMessages) };
  const roles = new Collection<string, unknown>([
    [GUILD, everyone],
    [STAFF, { id: STAFF, name: "staff", permissions: new PermissionsBitField(0n) }],
    [MUTED, { id: MUTED, name: "muted", permissions: new PermissionsBitField(0n) }],
    [VIP, { id: VIP, name: "vip", permissions: new PermissionsBitField(0n) }],
    [BOT_ROLE, { id: BOT_ROLE, name: "bot", permissions: new PermissionsBitField(opts.botPerms ?? BOT_PERMS) }],
  ]);
  const create = mock(async () => ({ id: "555" }));
  const guild = {
    id: GUILD,
    ownerId: "1",
    features: [] as string[],
    roles: { cache: roles, everyone },
    members: { cache: new Collection(), fetch: mock(async (o: { user: string }) => { throw new Error(`unknown ${o.user}`); }) },
    channels: {
      cache,
      create,
      fetch: mock(async (id?: string) => (id ? cache.get(id) ?? null : cache)),
    },
    client: { rest },
  };
  const botPerms = opts.botPerms ?? BOT_PERMS;
  const me = {
    id: BOT,
    permissions: new PermissionsBitField(botPerms),
    roles: { cache: new Collection([[GUILD, everyone], [BOT_ROLE, roles.get(BOT_ROLE)]]) },
    permissionsIn: (ch: { id: string }) => new PermissionsBitField(opts.inChannel?.[ch.id] ?? botPerms),
  };
  const refs = new Map<string, RefInfo>();
  const label = (ref: string, entity: string) => (entity === "role" ? `<@&${ref}>` : entity === "channel" ? `<#${ref}>` : `<@${ref}>`);
  const pctx = { guild, me, refs, label } as unknown as PrepareContext;
  const resolved: Record<string, string> = {};
  const actx = { guild, me, resolve: (r: string) => resolved[r] ?? r, reason: "REASON" } as unknown as ApplyContext;
  return { guild, me, rest, create, cache, refs, pctx, actx, resolved };
}

function handler(kind: Op["kind"]): OpHandler {
  const h = channelHandlers.find((x) => (x.kinds as readonly string[]).includes(kind));
  if (!h) throw new Error(`no handler for ${kind}`);
  return h;
}

async function prepareOk(ctx: PrepareContext, op: Op): Promise<PreparedOp> {
  const res = await handler(op.kind).prepare(ctx, op as never, 0);
  if ("error" in res) throw new Error(`unexpected error: ${res.error}`);
  return JSON.parse(JSON.stringify({ ...res, dependsOn: [] })) as PreparedOp;
}

async function prepareErr(ctx: PrepareContext, op: Op): Promise<string> {
  const res = await handler(op.kind).prepare(ctx, op as never, 0);
  if (!("error" in res)) throw new Error("expected an error");
  return res.error;
}

function setOws(ch: StubChannel, ows: Record<string, Ow>) {
  ch.permissionOverwrites.cache = owCache(ows);
}

describe("overwrite.set", () => {
  test("toggled covers allow, deny and inherit changes, with ManageRoles required in the channel", async () => {
    const ch = chan("10", "general", { ows: { [STAFF]: { deny: P.AddReactions | P.EmbedLinks } } });
    const { pctx } = setup([ch]);
    const prepared = await prepareOk(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF },
      flags: { SendMessages: "allow", AttachFiles: "deny", AddReactions: "inherit", EmbedLinks: "deny" },
    });
    expect(prepared.required).toEqual([{ scope: { kind: "channel", channelId: "10" }, permissions: ["ManageRoles"] }]);
    expect(prepared.toggled).toHaveLength(1);
    expect(prepared.toggled[0].scope).toEqual({ kind: "channel", channelId: "10" });
    expect(new Set(prepared.toggled[0].bits)).toEqual(new Set(["SendMessages", "AttachFiles", "AddReactions"]));
    expect(prepared.summary).toBe("**Set <@&200> in <#10>**: allow Send Messages · deny Attach Files · reset Add Reactions");
  });

  test("deny → inherit counts as a toggle", async () => {
    const ch = chan("10", "general", { ows: { [GUILD]: { deny: P.SendMessages } } });
    const { pctx } = setup([ch]);
    const prepared = await prepareOk(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: GUILD }, flags: { SendMessages: "inherit" },
    });
    expect(prepared.toggled[0].bits).toEqual(["SendMessages"]);
    expect(prepared.warnings.map((w) => w.kind)).toContain("everyone_changed");
  });

  test("private_to_public when @everyone's ViewChannel deny is removed", async () => {
    const ch = chan("10", "secret", { ows: { [GUILD]: { deny: P.ViewChannel } } });
    const { pctx } = setup([ch]);
    const prepared = await prepareOk(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: GUILD }, flags: { ViewChannel: "inherit" },
    });
    expect(prepared.warnings).toContainEqual({ kind: "private_to_public", text: "<#10> becomes visible to everyone" });
  });

  test("no private_to_public when the @everyone base role can't view anyway", async () => {
    const ch = chan("10", "secret", { ows: { [GUILD]: { deny: P.ViewChannel } } });
    const { pctx } = setup([ch], { everyonePerms: P.SendMessages });
    const prepared = await prepareOk(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: GUILD }, flags: { ViewChannel: "inherit" },
    });
    expect(prepared.warnings.map((w) => w.kind)).not.toContain("private_to_public");
  });

  test("risky_grant on a risky allow", async () => {
    const ch = chan("10", "general");
    const { pctx } = setup([ch], { botPerms: BOT_PERMS | P.ManageMessages });
    const prepared = await prepareOk(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF }, flags: { ManageMessages: "allow" },
    });
    expect(prepared.warnings).toContainEqual({ kind: "risky_grant", text: "<@&200> gets Manage Messages in <#10>" });
  });

  test("errors when the bot doesn't hold a flag it would toggle", async () => {
    const ch = chan("10", "general");
    const { pctx } = setup([ch]);
    const err = await prepareErr(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF }, flags: { BanMembers: "deny" },
    });
    expect(err).toContain("Ban Members");
  });

  test("errors when the bot lacks ManageRoles in the channel", async () => {
    const ch = chan("10", "general");
    const { pctx } = setup([ch], { inChannel: { "10": P.ViewChannel | P.SendMessages } });
    const err = await prepareErr(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF }, flags: { SendMessages: "allow" },
    });
    expect(err).toContain("Manage Permissions");
  });

  test("errors on unknown channel, unknown role, and a $ref channel", async () => {
    const { pctx } = setup([chan("10", "general")]);
    expect(await prepareErr(pctx, { kind: "overwrite.set", channel: "99", target: { type: "role", id: STAFF }, flags: { SendMessages: "allow" } }))
      .toContain("Unknown channel");
    expect(await prepareErr(pctx, { kind: "overwrite.set", channel: "10", target: { type: "role", id: "404" }, flags: { SendMessages: "allow" } }))
      .toContain("Unknown role");
    expect(await prepareErr(pctx, { kind: "overwrite.set", channel: "$ref:new", target: { type: "role", id: STAFF }, flags: { SendMessages: "allow" } }))
      .toContain("channel.create");
  });

  test("no_effect for a member overwrite on an Administrator", async () => {
    const ch = chan("10", "general");
    const s = setup([ch]);
    s.guild.members.fetch = mock(async (o: { user: string }) => ({ id: o.user, permissions: new PermissionsBitField(P.Administrator) }) as never);
    const prepared = await prepareOk(s.pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "member", id: "42" }, flags: { SendMessages: "deny" },
    });
    expect(prepared.warnings.map((w) => w.kind)).toContain("no_effect");
    expect(s.guild.members.fetch).toHaveBeenCalledWith({ user: "42", force: true });
  });

  test("apply writes with an explicit type and the reason", async () => {
    const ch = chan("10", "general", { ows: { [STAFF]: { deny: P.AddReactions } } });
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF }, flags: { SendMessages: "allow" },
    });
    await handler("overwrite.set").apply(s.actx, prepared);
    expect(s.guild.channels.fetch).toHaveBeenCalledWith("10", { force: true });
    expect(s.rest.put).toHaveBeenCalledWith(Routes.channelPermission("10", STAFF), {
      body: { id: STAFF, type: OverwriteType.Role, allow: P.SendMessages.toString(), deny: P.AddReactions.toString() },
      reason: "REASON",
    });
  });

  test("apply resolves a $ref role target", async () => {
    const ch = chan("10", "general");
    const s = setup([ch]);
    s.refs.set("mods", { name: "mods", entity: "role", opIndex: 0 });
    const prepared = await prepareOk(s.pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: "$ref:mods" }, flags: { SendMessages: "allow" },
    });
    s.resolved["$ref:mods"] = "333";
    await handler("overwrite.set").apply(s.actx, prepared);
    expect(s.rest.put.mock.calls[0][0]).toBe(Routes.channelPermission("10", "333"));
  });

  test("apply throws DriftError when the overwrite changed", async () => {
    const ch = chan("10", "general");
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF }, flags: { SendMessages: "allow" },
    });
    setOws(ch, { [STAFF]: { deny: P.EmbedLinks } });
    await expect(handler("overwrite.set").apply(s.actx, prepared)).rejects.toBeInstanceOf(DriftError);
    expect(s.rest.put).not.toHaveBeenCalled();
  });

  test("a category overwrite lists unsynced children as unaffected and synced ones in detail", async () => {
    const cat = chan("50", "Staff", { type: ChannelType.GuildCategory });
    const a = chan("51", "a", { parentId: "50", permissionsLocked: true });
    const b = chan("52", "b", { parentId: "50", permissionsLocked: false });
    const { pctx } = setup([cat, a, b]);
    const prepared = await prepareOk(pctx, {
      kind: "overwrite.set", channel: "50", target: { type: "role", id: STAFF }, flags: { SendMessages: "allow" },
    });
    expect(prepared.warnings).toContainEqual({ kind: "unsynced_children", text: "Not synced, so unaffected: <#52>" });
    expect(prepared.detail).toContainEqual({ kind: "text", text: "Synced channels that follow this category: <#51>" });
  });
});

describe("overwrite.clear", () => {
  test("toggles every bit in the removed overwrite and deletes with the reason", async () => {
    const ch = chan("10", "general", { ows: { [STAFF]: { allow: P.SendMessages, deny: P.AddReactions } } });
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, { kind: "overwrite.clear", channel: "10", target: { type: "role", id: STAFF } });
    expect(new Set(prepared.toggled[0].bits)).toEqual(new Set(["SendMessages", "AddReactions"]));
    expect(prepared.detail).toEqual([
      { kind: "diff", title: "\\@staff", lines: ["- deny  Add Reactions", "  inherit Add Reactions", "- allow Send Messages", "  inherit Send Messages"] },
    ]);
    await handler("overwrite.clear").apply(s.actx, prepared);
    expect(s.rest.delete).toHaveBeenCalledWith(Routes.channelPermission("10", STAFF), { reason: "REASON" });
  });

  test("errors when there is no overwrite", async () => {
    const { pctx } = setup([chan("10", "general")]);
    expect(await prepareErr(pctx, { kind: "overwrite.clear", channel: "10", target: { type: "role", id: STAFF } })).toContain("no overwrite");
  });
});

describe("channel.lock", () => {
  test("denies the lock flags for @everyone, allows staff first, warns about other posting roles", async () => {
    const ch = chan("10", "general", { ows: { [VIP]: { allow: P.SendMessages } } });
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, { kind: "channel.lock", channel: "10", allowRoles: [STAFF] });
    expect(prepared.summary).toBe("**Lock <#10>**: only <@&200> can post");
    expect(prepared.warnings).toContainEqual({
      kind: "lock_incomplete",
      text: "<@&202> can still post in <#10>. Its own allow overrides the lock.",
    });
    expect(prepared.warnings.map((w) => w.kind)).toContain("everyone_changed");
    expect(new Set(prepared.toggled[0].bits)).toEqual(
      new Set(["SendMessages", "SendMessagesInThreads", "CreatePublicThreads", "CreatePrivateThreads", "AddReactions"]),
    );

    await handler("channel.lock").apply(s.actx, prepared);
    const routes = s.rest.put.mock.calls.map((c) => c[0]);
    expect(routes).toEqual([Routes.channelPermission("10", STAFF), Routes.channelPermission("10", GUILD)]);
    for (const call of s.rest.put.mock.calls) expect((call[1] as { reason: string }).reason).toBe("REASON");
    const everyoneBody = (s.rest.put.mock.calls[1][1] as { body: { deny: string; type: number } }).body;
    expect(BigInt(everyoneBody.deny)).toBe(P.SendMessages | P.SendMessagesInThreads | P.CreatePublicThreads | P.CreatePrivateThreads | P.AddReactions);
    expect(everyoneBody.type).toBe(OverwriteType.Role);
  });

  test("unlock resets the flags to inherit and deletes an emptied overwrite", async () => {
    const lockBits = P.SendMessages | P.SendMessagesInThreads | P.CreatePublicThreads | P.CreatePrivateThreads | P.AddReactions;
    const ch = chan("10", "general", { ows: { [GUILD]: { deny: lockBits } } });
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, { kind: "channel.lock", channel: "10", unlock: true });
    expect(prepared.toggled[0].bits).toHaveLength(5);
    await handler("channel.lock").apply(s.actx, prepared);
    expect(s.rest.delete).toHaveBeenCalledWith(Routes.channelPermission("10", GUILD), { reason: "REASON" });
  });

  test("a failure after an earlier overwrite write is partial; a first-write failure is not", async () => {
    const s = setup([chan("10", "general")]);
    const prepared = await prepareOk(s.pctx, { kind: "channel.lock", channel: "10", allowRoles: [STAFF] });
    let calls = 0;
    s.rest.put.mockImplementation(async () => {
      if (++calls === 2) throw new Error("Missing Permissions");
    });
    await expect(handler("channel.lock").apply(s.actx, prepared)).rejects.toBeInstanceOf(PartialError);

    s.rest.put.mockImplementation(async () => {
      throw new Error("Missing Permissions");
    });
    const err = await handler("channel.lock").apply(s.actx, prepared).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PartialError);
  });

  test("unlock with allowRoles is rejected", async () => {
    const { pctx } = setup([chan("10", "general")]);
    expect(await prepareErr(pctx, { kind: "channel.lock", channel: "10", unlock: true, allowRoles: [STAFF] })).toContain("allowRoles");
  });

  test("drift baseline is not advanced between ops: a set after a lock on the same target drifts", async () => {
    const ch = chan("10", "general");
    const s = setup([ch]);
    const lock = await prepareOk(s.pctx, { kind: "channel.lock", channel: "10" });
    const set = await prepareOk(s.pctx, { kind: "overwrite.set", channel: "10", target: { type: "role", id: GUILD }, flags: { EmbedLinks: "deny" } });
    await handler("channel.lock").apply(s.actx, lock);
    setOws(ch, { [GUILD]: { deny: P.SendMessages } });
    await expect(handler("overwrite.set").apply(s.actx, set)).rejects.toBeInstanceOf(DriftError);
  });
});

describe("channel.sync", () => {
  function syncSetup() {
    const cat = chan("50", "Staff", { type: ChannelType.GuildCategory, ows: { [GUILD]: { deny: P.ViewChannel }, [STAFF]: { allow: P.ViewChannel } } });
    const ch = chan("51", "mods", { parentId: "50", permissionsLocked: false, ows: { [GUILD]: { deny: P.ViewChannel }, [STAFF]: { deny: P.SendMessages } } });
    return { cat, ch, ...setup([cat, ch]) };
  }

  test("requires ManageChannels + ManageRoles and toggles the full diff to the parent", async () => {
    const { pctx } = syncSetup();
    const prepared = await prepareOk(pctx, { kind: "channel.sync", channel: "51" });
    expect(prepared.required).toEqual([{ scope: { kind: "channel", channelId: "51" }, permissions: ["ManageChannels", "ManageRoles"] }]);
    expect(new Set(prepared.toggled[0].bits)).toEqual(new Set(["ViewChannel", "SendMessages"]));
    const snap = prepared.snapshot as { channel: object; parent: object };
    expect(Object.keys(snap.channel).sort()).toEqual([GUILD, STAFF].sort());
    expect(Object.keys(snap.parent).sort()).toEqual([GUILD, STAFF].sort());
  });

  test("apply edits overwrites to the parent's with the reason", async () => {
    const s = syncSetup();
    const prepared = await prepareOk(s.pctx, { kind: "channel.sync", channel: "51" });
    await handler("channel.sync").apply(s.actx, prepared);
    expect(s.ch.edit).toHaveBeenCalledTimes(1);
    const arg = s.ch.edit.mock.calls[0][0] as { permissionOverwrites: { id: string; type: number; allow: bigint; deny: bigint }[]; reason: string };
    expect(arg.reason).toBe("REASON");
    expect(arg.permissionOverwrites).toEqual([
      { id: GUILD, type: OverwriteType.Role, allow: 0n, deny: P.ViewChannel },
      { id: STAFF, type: OverwriteType.Role, allow: P.ViewChannel, deny: 0n },
    ]);
  });

  test("drift on the channel", async () => {
    const s = syncSetup();
    const prepared = await prepareOk(s.pctx, { kind: "channel.sync", channel: "51" });
    setOws(s.ch, { [GUILD]: { deny: P.ViewChannel } });
    await expect(handler("channel.sync").apply(s.actx, prepared)).rejects.toBeInstanceOf(DriftError);
    expect(s.ch.edit).not.toHaveBeenCalled();
  });

  test("drift on the parent", async () => {
    const s = syncSetup();
    const prepared = await prepareOk(s.pctx, { kind: "channel.sync", channel: "51" });
    setOws(s.cat, { [GUILD]: { deny: P.ViewChannel } });
    await expect(handler("channel.sync").apply(s.actx, prepared)).rejects.toThrow(/Staff's permissions changed/);
    expect(s.ch.edit).not.toHaveBeenCalled();
  });

  test("errors when already synced or not in a category", async () => {
    const cat = chan("50", "Staff", { type: ChannelType.GuildCategory, ows: { [STAFF]: { allow: P.ViewChannel } } });
    const ch = chan("51", "mods", { parentId: "50", ows: { [STAFF]: { allow: P.ViewChannel } } });
    const top = chan("52", "top");
    const { pctx } = setup([cat, ch, top]);
    expect(await prepareErr(pctx, { kind: "channel.sync", channel: "51" })).toContain("already synced");
    expect(await prepareErr(pctx, { kind: "channel.sync", channel: "52" })).toContain("not in a category");
  });

  test("refuses when the channel has overwrite targets the category lacks, at prepare and at apply", async () => {
    const s = syncSetup();
    setOws(s.ch, { [GUILD]: { deny: P.ViewChannel }, [MUTED]: { deny: P.SendMessages }, [BOT]: { allow: P.ViewChannel, type: OverwriteType.Member } });
    const err = await prepareErr(s.pctx, { kind: "channel.sync", channel: "51" });
    expect(err).toContain("<@&201>");
    expect(err).toContain("<@900>");
    expect(err).toContain("overwrite.clear");

    setOws(s.ch, { [GUILD]: { deny: P.ViewChannel } });
    const prepared = await prepareOk(s.pctx, { kind: "channel.sync", channel: "51" });
    const snap = prepared.snapshot as { channel: Record<string, unknown> };
    snap.channel[MUTED] = { type: OverwriteType.Role, allow: "0", deny: String(P.SendMessages) };
    setOws(s.ch, { [GUILD]: { deny: P.ViewChannel }, [MUTED]: { deny: P.SendMessages } });
    await expect(handler("channel.sync").apply(s.actx, prepared)).rejects.toThrow(/overwrite\.clear/);
    expect(s.ch.edit).not.toHaveBeenCalled();
  });

  test("private_to_public when syncing to a public parent", async () => {
    const cat = chan("50", "Public", { type: ChannelType.GuildCategory, ows: { [GUILD]: { allow: P.SendMessages } } });
    const ch = chan("51", "hidden", { parentId: "50", ows: { [GUILD]: { deny: P.ViewChannel } } });
    const { pctx } = setup([cat, ch]);
    const prepared = await prepareOk(pctx, { kind: "channel.sync", channel: "51" });
    expect(prepared.warnings).toContainEqual({ kind: "private_to_public", text: "<#51> becomes visible to everyone" });
  });
});

describe("channel.clone", () => {
  test("requires ManageChannels + ManageRoles in the source's parent scope and toggles all copied bits", async () => {
    const cat = chan("50", "Staff", { type: ChannelType.GuildCategory });
    const src = chan("51", "mods", { parentId: "50", ows: { [GUILD]: { deny: P.ViewChannel }, [STAFF]: { allow: P.SendMessages } } });
    const s = setup([cat, src]);
    const prepared = await prepareOk(s.pctx, { kind: "channel.clone", source: "51", name: "mods-2" });
    expect(prepared.required).toEqual([
      { scope: { kind: "channel", channelId: "51" }, permissions: ["ViewChannel"] },
      { scope: { kind: "channel", channelId: "50" }, permissions: ["ManageChannels", "ManageRoles"] },
    ]);
    expect(prepared.toggled).toEqual([{ scope: { kind: "channel", channelId: "50" }, bits: ["ViewChannel", "SendMessages"] }]);
    expect((prepared.snapshot as { sourceId: string }).sourceId).toBe("51");

    const out = await handler("channel.clone").apply(s.actx, prepared);
    expect(out.createdId).toBe("777");
    expect(src.clone).toHaveBeenCalledWith({ name: "mods-2", reason: "REASON" });
  });

  test("top-level source without overwrites needs only ManageChannels at guild scope", async () => {
    const { pctx } = setup([chan("51", "plain")]);
    const prepared = await prepareOk(pctx, { kind: "channel.clone", source: "51" });
    expect(prepared.required).toEqual([
      { scope: { kind: "channel", channelId: "51" }, permissions: ["ViewChannel"] },
      { scope: { kind: "guild" }, permissions: ["ManageChannels"] },
    ]);
    expect(prepared.toggled).toEqual([]);
  });

  test("drift when the source's overwrites change", async () => {
    const src = chan("51", "mods", { ows: { [STAFF]: { allow: P.SendMessages } } });
    const s = setup([src]);
    const prepared = await prepareOk(s.pctx, { kind: "channel.clone", source: "51" });
    setOws(src, {});
    await expect(handler("channel.clone").apply(s.actx, prepared)).rejects.toBeInstanceOf(DriftError);
    expect(src.clone).not.toHaveBeenCalled();
  });
});

describe("channel.clone settings drift", () => {
  test("drift when a copied setting changed after prepare", async () => {
    const src = chan("51", "mods", { topic: "rules here", rateLimitPerUser: 5 });
    const s = setup([src]);
    const prepared = await prepareOk(s.pctx, { kind: "channel.clone", source: "51" });
    src.topic = "something else";
    await expect(handler("channel.clone").apply(s.actx, prepared)).rejects.toThrow(/settings changed/);
    src.topic = "rules here";
    (src as { nsfw?: boolean }).nsfw = true;
    await expect(handler("channel.clone").apply(s.actx, prepared)).rejects.toBeInstanceOf(DriftError);
    expect(src.clone).not.toHaveBeenCalled();
    (src as { nsfw?: boolean }).nsfw = undefined;
    await handler("channel.clone").apply(s.actx, prepared);
    expect(src.clone).toHaveBeenCalledTimes(1);
  });
});

describe("channel.move", () => {
  function moveSetup(extra: { inChannel?: Record<string, bigint> } = {}) {
    const a = chan("50", "Old", { type: ChannelType.GuildCategory, rawPosition: 0 });
    const b = chan("60", "New", { type: ChannelType.GuildCategory, rawPosition: 1, ows: { [GUILD]: { deny: P.ViewChannel }, [BOT_ROLE]: { allow: P.ViewChannel } } });
    const ch = chan("51", "chat", { parentId: "50", rawPosition: 0 });
    const x = chan("61", "x", { parentId: "60", rawPosition: 0 });
    const y = chan("62", "y", { parentId: "60", rawPosition: 1 });
    const v = chan("63", "voice", { parentId: "60", rawPosition: 0, type: ChannelType.GuildVoice });
    return { ch, b, ...setup([a, b, ch, x, y, v], extra) };
  }

  test("requires ManageChannels on the channel and on the destination", async () => {
    const { pctx } = moveSetup();
    const prepared = await prepareOk(pctx, { kind: "channel.move", channel: "51", parent: "60", after: "61" });
    expect(prepared.required).toEqual([
      { scope: { kind: "channel", channelId: "51" }, permissions: ["ManageChannels"] },
      { scope: { kind: "channel", channelId: "60" }, permissions: ["ManageChannels"] },
    ]);
    expect(prepared.toggled).toEqual([]);
    expect(prepared.summary).toBe("**Move <#51>** to New after <#61>");
    expect(prepared.detail[0]).toEqual({ kind: "diff", lines: ["  Old", "- #chat", "  New", "  #x", "+ #chat"] });
  });

  test("moving to top level requires ManageChannels at guild scope", async () => {
    const { pctx } = moveSetup();
    const prepared = await prepareOk(pctx, { kind: "channel.move", channel: "51", parent: null });
    expect(prepared.required[1]).toEqual({ scope: { kind: "guild" }, permissions: ["ManageChannels"] });
  });

  test("errors when the bot lacks ManageChannels on the destination", async () => {
    const { pctx } = moveSetup({ inChannel: { "60": P.ViewChannel } });
    expect(await prepareErr(pctx, { kind: "channel.move", channel: "51", parent: "60" })).toContain("<#60>");
  });

  test("with syncPermissions also requires ManageRoles and toggles the diff to the destination", async () => {
    const { pctx } = moveSetup();
    const prepared = await prepareOk(pctx, { kind: "channel.move", channel: "51", parent: "60", syncPermissions: true });
    expect(prepared.required).toContainEqual({ scope: { kind: "channel", channelId: "51" }, permissions: ["ManageRoles"] });
    expect(prepared.toggled).toEqual([{ scope: { kind: "channel", channelId: "51" }, bits: ["ViewChannel"] }]);
  });

  test("syncPermissions refuses to drop overwrites the destination lacks", async () => {
    const s = moveSetup();
    setOws(s.ch, { [STAFF]: { allow: P.SendMessages } });
    expect(await prepareErr(s.pctx, { kind: "channel.move", channel: "51", parent: "60", syncPermissions: true })).toContain("<@&200>");
    setOws(s.ch, { [GUILD]: { deny: P.SendMessages } });
    await prepareOk(s.pctx, { kind: "channel.move", channel: "51", parent: "60", syncPermissions: true });
  });

  test("syncPermissions that would hide the channel from the bot is rejected", async () => {
    const s = moveSetup();
    setOws(s.b, { [GUILD]: { deny: P.ViewChannel } });
    expect(await prepareErr(s.pctx, { kind: "channel.move", channel: "51", parent: "60", syncPermissions: true })).toContain("View Channel");
  });

  test("apply sends one positions PATCH with a single parent_id, lock_permissions and the reason", async () => {
    const s = moveSetup();
    const prepared = await prepareOk(s.pctx, { kind: "channel.move", channel: "51", parent: "60", after: "61", syncPermissions: true });
    await handler("channel.move").apply(s.actx, prepared);
    expect(s.rest.patch).toHaveBeenCalledTimes(1);
    const [route, opts] = s.rest.patch.mock.calls[0] as [string, { body: Record<string, unknown>[]; reason: string }];
    expect(route).toBe(Routes.guildChannels(GUILD));
    expect(opts.reason).toBe("REASON");
    expect(opts.body).toEqual([
      { id: "61", position: 0 },
      { id: "51", position: 1, parent_id: "60", lock_permissions: true },
      { id: "62", position: 2 },
    ]);
    expect(opts.body.filter((e) => "parent_id" in e)).toHaveLength(1);
    expect(s.ch.edit).not.toHaveBeenCalled();
  });

  test("a sync that fails after a same-category reorder is partial", async () => {
    const s = moveSetup();
    const ch = s.cache.get("61")!;
    setOws(ch, { [GUILD]: { deny: P.ViewChannel } });
    const prepared = await prepareOk(s.pctx, { kind: "channel.move", channel: "61", after: "62", syncPermissions: true });
    ch.edit.mockImplementation(async () => {
      throw new Error("Missing Permissions");
    });
    await expect(handler("channel.move").apply(s.actx, prepared)).rejects.toBeInstanceOf(PartialError);
    expect(s.rest.patch).toHaveBeenCalledTimes(1);
  });

  test("a reorder within the same category sends no parent_id", async () => {
    const s = moveSetup();
    const prepared = await prepareOk(s.pctx, { kind: "channel.move", channel: "62", after: null });
    await handler("channel.move").apply(s.actx, prepared);
    const body = (s.rest.patch.mock.calls[0][1] as { body: Record<string, unknown>[] }).body;
    expect(body).toEqual([{ id: "62", position: 0 }, { id: "61", position: 1 }]);
  });

  test("drift when the channel moved since prepare", async () => {
    const s = moveSetup();
    const prepared = await prepareOk(s.pctx, { kind: "channel.move", channel: "51", parent: "60" });
    s.ch.parentId = null;
    await expect(handler("channel.move").apply(s.actx, prepared)).rejects.toBeInstanceOf(DriftError);
    expect(s.rest.patch).not.toHaveBeenCalled();
  });

  test("rejects placing a text channel after a voice channel", async () => {
    const { pctx } = moveSetup();
    expect(await prepareErr(pctx, { kind: "channel.move", channel: "51", parent: "60", after: "63" })).toContain("different group");
  });
});

describe("buildPositionsBody", () => {
  test("only the moved channel carries parent_id", () => {
    const sibs = [chan("1", "a"), chan("2", "b")] as never[];
    const body = buildPositionsBody(sibs, chan("3", "c") as never, "1", { id: "9", lockPermissions: false });
    expect(body).toEqual([{ id: "1", position: 0 }, { id: "3", position: 1, parent_id: "9" }, { id: "2", position: 2 }]);
  });
});

describe("channel.create", () => {
  test("validation: forums need Community, create topics cap at 1024, no slowmode on announcements, no NSFW categories", async () => {
    const s = setup([]);
    expect(await prepareErr(s.pctx, { kind: "channel.create", name: "help", type: "forum" })).toContain("Community");
    s.guild.features.push("COMMUNITY");
    await prepareOk(s.pctx, { kind: "channel.create", name: "help", type: "forum", topic: "x".repeat(1024) });
    expect(await prepareErr(s.pctx, { kind: "channel.create", name: "help", type: "forum", topic: "x".repeat(1025) })).toContain("1024");
    expect(await prepareErr(s.pctx, { kind: "channel.create", name: "t", type: "text", topic: "x".repeat(1025) })).toContain("1024");
    expect(await prepareErr(s.pctx, { kind: "channel.create", name: "news", type: "announcement", slowmodeSeconds: 5 })).toContain("announcement");
    expect(await prepareErr(s.pctx, { kind: "channel.create", name: "Cat", type: "category", nsfw: true })).toContain("NSFW");
  });

  test("folds overwrites into the create call with the reason, scope from the parent", async () => {
    const cat = chan("50", "Staff", { type: ChannelType.GuildCategory });
    const s = setup([cat]);
    const prepared = await prepareOk(s.pctx, {
      kind: "channel.create", name: "mods", type: "text", parent: "50",
      overwrites: [
        { target: { type: "role", id: GUILD }, flags: { ViewChannel: "deny" } },
        { target: { type: "role", id: STAFF }, flags: { ViewChannel: "allow", SendMessages: "allow" } },
        { target: { type: "role", id: BOT_ROLE }, flags: { ViewChannel: "allow" } },
      ],
    });
    expect(prepared.required).toEqual([{ scope: { kind: "channel", channelId: "50" }, permissions: ["ManageChannels", "ManageRoles"] }]);
    expect(prepared.toggled).toEqual([{ scope: { kind: "channel", channelId: "50" }, bits: ["ViewChannel", "SendMessages"] }]);
    expect(prepared.summary).toBe("**Create #mods** in Staff");

    const out = await handler("channel.create").apply(s.actx, prepared);
    expect(out.createdId).toBe("555");
    expect(s.create).toHaveBeenCalledWith({
      name: "mods", type: ChannelType.GuildText, parent: "50", topic: undefined, rateLimitPerUser: undefined, nsfw: undefined,
      permissionOverwrites: [
        { id: GUILD, type: OverwriteType.Role, allow: 0n, deny: P.ViewChannel },
        { id: STAFF, type: OverwriteType.Role, allow: P.ViewChannel | P.SendMessages, deny: 0n },
        { id: BOT_ROLE, type: OverwriteType.Role, allow: P.ViewChannel, deny: 0n },
      ],
      reason: "REASON",
    });
  });

  test("a $ref parent uses the ref's parentId or guild as scope", async () => {
    const s = setup([]);
    s.refs.set("cat", { name: "New Cat", entity: "channel", opIndex: 0, isCategory: true });
    const prepared = await prepareOk(s.pctx, { kind: "channel.create", name: "c", type: "text", parent: "$ref:cat" });
    expect(prepared.required).toEqual([{ scope: { kind: "guild" }, permissions: ["ManageChannels"] }]);
    expect(prepared.summary).toBe("**Create #c** in New Cat");
  });

  test("errors when the bot can't grant a create-time overwrite bit", async () => {
    const { pctx } = setup([]);
    const err = await prepareErr(pctx, {
      kind: "channel.create", name: "c", type: "text",
      overwrites: [{ target: { type: "role", id: STAFF }, flags: { BanMembers: "allow" } }],
    });
    expect(err).toContain("Ban Members");
  });
});

describe("channel.edit", () => {
  test("rename summary, ManageChannels required, reason on edit", async () => {
    const ch = chan("10", "general");
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, { kind: "channel.edit", channel: "10", name: "lobby" });
    expect(prepared.summary).toBe("**Rename <#10>** to #lobby");
    expect(prepared.required).toEqual([{ scope: { kind: "channel", channelId: "10" }, permissions: ["ManageChannels"] }]);
    expect(prepared.detail).toEqual([{ kind: "text", text: "Name: #general → #lobby" }]);
    await handler("channel.edit").apply(s.actx, prepared);
    expect(ch.edit).toHaveBeenCalledWith({ reason: "REASON", name: "lobby" });
  });

  test("apply sends only fields that differ from the live value", async () => {
    const ch = chan("10", "general", { rateLimitPerUser: 0 });
    (ch as { nsfw?: boolean }).nsfw = true;
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, { kind: "channel.edit", channel: "10", nsfw: true, slowmodeSeconds: 30 });
    expect(prepared.summary).toBe("**Edit <#10>**: slowmode");
    await handler("channel.edit").apply(s.actx, prepared);
    expect(ch.edit).toHaveBeenCalledWith({ reason: "REASON", rateLimitPerUser: 30 });
  });

  test("drift when a touched field changed", async () => {
    const ch = chan("10", "general");
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, { kind: "channel.edit", channel: "10", slowmodeSeconds: 10 });
    ch.rateLimitPerUser = 5;
    await expect(handler("channel.edit").apply(s.actx, prepared)).rejects.toBeInstanceOf(DriftError);
  });

  test("rejects fields the channel type doesn't support", async () => {
    const { pctx } = setup([chan("10", "general")]);
    expect(await prepareErr(pctx, { kind: "channel.edit", channel: "10", bitrate: 64000 })).toContain("Bitrate");
  });
});

describe("channel.forumTags", () => {
  test("merges adds and renames over the existing tags", async () => {
    const forum = chan("10", "help", {
      type: ChannelType.GuildForum,
      availableTags: [{ id: "1", name: "bug", moderated: false, emoji: null }],
    });
    const s = setup([forum]);
    const prepared = await prepareOk(s.pctx, {
      kind: "channel.forumTags", channel: "10", add: [{ name: "idea", emoji: "💡" }], rename: [{ tagId: "1", name: "bugs" }],
    });
    expect(prepared.required).toEqual([{ scope: { kind: "channel", channelId: "10" }, permissions: ["ManageChannels"] }]);
    await handler("channel.forumTags").apply(s.actx, prepared);
    expect(forum.edit).toHaveBeenCalledWith({
      availableTags: [
        { id: "1", name: "bugs", moderated: false, emoji: null },
        { name: "idea", moderated: false, emoji: { id: null, name: "💡" } },
      ],
      reason: "REASON",
    });
  });
});

describe("untrusted names in rendered text", () => {
  test("category names are escaped in the move summary and fence-safe in the tree", async () => {
    const a = chan("50", "**Old** ||x||", { type: ChannelType.GuildCategory });
    const b = chan("60", "New ```js", { type: ChannelType.GuildCategory, rawPosition: 1 });
    const ch = chan("51", "chat", { parentId: "50" });
    const { pctx } = setup([a, b, ch]);
    const prepared = await prepareOk(pctx, { kind: "channel.move", channel: "51", parent: "60" });
    expect(prepared.summary).toBe("**Move <#51>** to New \\`\\`\\`js");
    const tree = (prepared.detail[0] as { lines: string[] }).lines;
    expect(tree.join("\n")).not.toContain("```");
    expect(tree[0]).toBe("  **Old** ||x||");
  });

  test("a role name can't close the diff fence", async () => {
    const s = setup([chan("10", "general")]);
    (s.guild.roles.cache.get(STAFF) as { name: string }).name = "a```b";
    const prepared = await prepareOk(s.pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF }, flags: { SendMessages: "allow" },
    });
    expect((prepared.detail[0] as { title: string }).title).not.toContain("```");
  });

  test("mention syntax in a category name doesn't render as a mention", async () => {
    const cat = chan("50", "<@&1> @everyone", { type: ChannelType.GuildCategory, ows: { [STAFF]: { allow: P.SendMessages } } });
    const ch = chan("51", "c", { parentId: "50" });
    const { pctx } = setup([cat, ch]);
    const prepared = await prepareOk(pctx, { kind: "channel.sync", channel: "51" });
    expect(prepared.summary).toBe("**Sync <#51>** with \\<\\@&1> \\@everyone's permissions");
  });

  test("line breaks are rejected in channel and tag names", async () => {
    const forum = chan("10", "help", { type: ChannelType.GuildForum, availableTags: [] });
    const { pctx } = setup([forum, chan("11", "src")]);
    expect(await prepareErr(pctx, { kind: "channel.create", name: "a\nb", type: "text" })).toContain("line breaks");
    expect(await prepareErr(pctx, { kind: "channel.clone", source: "11", name: "a\r\n# b" })).toContain("line breaks");
    expect(await prepareErr(pctx, { kind: "channel.edit", channel: "11", name: "a\0" })).toContain("line breaks");
    expect(await prepareErr(pctx, { kind: "channel.forumTags", channel: "10", add: [{ name: "x\ny" }] })).toContain("line breaks");
  });

  test("a create topic is escaped in the settings detail", async () => {
    const { pctx } = setup([]);
    const prepared = await prepareOk(pctx, { kind: "channel.create", name: "c", type: "text", topic: "||spoiler||" });
    expect((prepared.detail[0] as { text: string }).text).toContain("Topic: \\|\\|spoiler\\|\\|");
  });
});

describe("Manage Permissions in overwrites", () => {
  test("toggling ManageRoles requires an Administrator approver", async () => {
    const { pctx } = setup([chan("10", "general")], { botPerms: BOT_PERMS | P.Administrator });
    const prepared = await prepareOk(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF }, flags: { ManageRoles: "allow" },
    });
    expect(prepared.required).toContainEqual({ scope: { kind: "guild" }, permissions: ["Administrator"] });
  });

  test("clearing an overwrite that holds ManageRoles also requires Administrator", async () => {
    const ch = chan("10", "general", { ows: { [STAFF]: { allow: P.ManageRoles } } });
    const { pctx } = setup([ch], { botPerms: BOT_PERMS | P.Administrator });
    const prepared = await prepareOk(pctx, { kind: "overwrite.clear", channel: "10", target: { type: "role", id: STAFF } });
    expect(prepared.required).toContainEqual({ scope: { kind: "guild" }, permissions: ["Administrator"] });
  });

  test("a create overwrite with ManageRoles requires Administrator", async () => {
    const { pctx } = setup([], { botPerms: BOT_PERMS | P.Administrator });
    const prepared = await prepareOk(pctx, {
      kind: "channel.create", name: "c", type: "text", overwrites: [{ target: { type: "role", id: STAFF }, flags: { ManageRoles: "allow" } }],
    });
    expect(prepared.required).toContainEqual({ scope: { kind: "guild" }, permissions: ["Administrator"] });
  });

  test("other toggles don't require Administrator", async () => {
    const { pctx } = setup([chan("10", "general")]);
    const prepared = await prepareOk(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF }, flags: { SendMessages: "allow" },
    });
    expect(prepared.required).toHaveLength(1);
  });
});

describe("bot permission checks", () => {
  test("clone requires the bot to see the source", async () => {
    const { pctx } = setup([chan("51", "src")], { inChannel: { "51": P.ManageChannels } });
    expect(await prepareErr(pctx, { kind: "channel.clone", source: "51" })).toContain("View Channel");
  });

  test("create rejects overwrites that hide the new channel from the bot", async () => {
    const { pctx } = setup([]);
    const err = await prepareErr(pctx, {
      kind: "channel.create", name: "c", type: "text", overwrites: [{ target: { type: "role", id: GUILD }, flags: { ViewChannel: "deny" } }],
    });
    expect(err).toContain("remove the bot's View Channel");
  });

  test("a voice overwrite that takes away the bot's Connect is rejected", async () => {
    const { pctx } = setup([chan("10", "vc", { type: ChannelType.GuildVoice })]);
    const err = await prepareErr(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: GUILD }, flags: { Connect: "deny" },
    });
    expect(err).toContain("Connect");
  });

  test("the lockout check re-runs at apply against live overwrites", async () => {
    const ch = chan("10", "**bold**", { ows: { [BOT_ROLE]: { allow: P.ViewChannel } } });
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: GUILD }, flags: { ViewChannel: "deny" },
    });
    setOws(ch, {});
    const err = await handler("overwrite.set").apply(s.actx, prepared).catch((e: Error) => e.message);
    expect(err).toContain("View Channel in <#10>");
    expect(err).not.toContain("**");
    expect(s.rest.put).not.toHaveBeenCalled();
  });

  test("overwrite bits held at guild level are allowed even if missing in the parent", async () => {
    const cat = chan("50", "Cat", { type: ChannelType.GuildCategory });
    const ch = chan("51", "c", { parentId: "50" });
    const { pctx } = setup([cat, ch], { inChannel: { "50": BOT_PERMS & ~P.EmbedLinks } });
    await prepareOk(pctx, { kind: "overwrite.set", channel: "51", target: { type: "role", id: STAFF }, flags: { EmbedLinks: "allow" } });
  });

  test("an @everyone ManageRoles allow doesn't count as the bot's explicit overwrite", async () => {
    const ch = chan("10", "general", { ows: { [GUILD]: { allow: P.ManageRoles } } });
    const { pctx } = setup([ch]);
    const err = await prepareErr(pctx, {
      kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF }, flags: { BanMembers: "deny" },
    });
    expect(err).toContain("Ban Members");
  });

  test("create in a category requires the bot to see the category", async () => {
    const cat = chan("50", "Cat", { type: ChannelType.GuildCategory });
    const { pctx } = setup([cat], { inChannel: { "50": BOT_PERMS & ~P.ViewChannel } });
    expect(await prepareErr(pctx, { kind: "channel.create", name: "c", type: "text", parent: "50" })).toContain("View Channel");
  });

  test("create under a $ref category checks the bot's permissions in that category at apply", async () => {
    const cat = chan("70", "Fresh", { type: ChannelType.GuildCategory });
    const s = setup([cat], { inChannel: { "70": P.ViewChannel } });
    s.refs.set("cat", { name: "Fresh", entity: "channel", opIndex: 0, isCategory: true });
    const prepared = await prepareOk(s.pctx, { kind: "channel.create", name: "c", type: "text", parent: "$ref:cat" });
    s.resolved["$ref:cat"] = "70";
    await expect(handler("channel.create").apply(s.actx, prepared)).rejects.toThrow(/<#70>/);
    expect(s.create).not.toHaveBeenCalled();
  });
});

describe("warnings and targets", () => {
  test("create with overwrites under a private category warns that the channel is public", async () => {
    const cat = chan("50", "Staff", { type: ChannelType.GuildCategory, ows: { [GUILD]: { deny: P.ViewChannel }, [BOT_ROLE]: { allow: P.ViewChannel } } });
    const { pctx } = setup([cat]);
    const prepared = await prepareOk(pctx, {
      kind: "channel.create", name: "c", type: "text", parent: "50",
      overwrites: [{ target: { type: "role", id: STAFF }, flags: { SendMessages: "allow" } }],
    });
    expect(prepared.warnings.map((w) => w.kind)).toContain("private_to_public");
  });

  test("create without overwrites under a private category inherits it, no warning", async () => {
    const cat = chan("50", "Staff", { type: ChannelType.GuildCategory, ows: { [GUILD]: { deny: P.ViewChannel }, [BOT_ROLE]: { allow: P.ViewChannel } } });
    const { pctx } = setup([cat]);
    const prepared = await prepareOk(pctx, { kind: "channel.create", name: "c", type: "text", parent: "50" });
    expect(prepared.warnings).toEqual([]);
  });

  test("lock_incomplete covers member overwrites", async () => {
    const ch = chan("10", "general", { ows: { "42": { type: OverwriteType.Member, allow: P.SendMessages } } });
    const { pctx } = setup([ch]);
    const prepared = await prepareOk(pctx, { kind: "channel.lock", channel: "10" });
    expect(prepared.warnings).toContainEqual({ kind: "lock_incomplete", text: "<@42> can still post in <#10>. Its own allow overrides the lock." });
  });

  test("unlock only resets denied flags and keeps explicit allows", async () => {
    const ch = chan("10", "general", { ows: { [GUILD]: { deny: P.SendMessages, allow: P.AddReactions } } });
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, { kind: "channel.lock", channel: "10", unlock: true });
    expect(prepared.toggled[0].bits).toEqual(["SendMessages"]);
    await handler("channel.lock").apply(s.actx, prepared);
    const body = (s.rest.put.mock.calls[0][1] as { body: { allow: string; deny: string } }).body;
    expect(body).toMatchObject({ allow: P.AddReactions.toString(), deny: "0" });
  });

  test("no_effect on a create-time member overwrite for an Administrator", async () => {
    const s = setup([]);
    s.guild.members.fetch = mock(async (o: { user: string }) => ({ id: o.user, permissions: new PermissionsBitField(P.Administrator) }) as never);
    const prepared = await prepareOk(s.pctx, {
      kind: "channel.create", name: "c", type: "text", overwrites: [{ target: { type: "member", id: "42" }, flags: { SendMessages: "deny" } }],
    });
    expect(prepared.warnings.map((w) => w.kind)).toContain("no_effect");
  });

  test("clone warns when it copies an @everyone overwrite", async () => {
    const src = chan("51", "src", { ows: { [GUILD]: { deny: P.SendMessages } } });
    const { pctx } = setup([src]);
    const prepared = await prepareOk(pctx, { kind: "channel.clone", source: "51" });
    expect(prepared.warnings.map((w) => w.kind)).toContain("everyone_changed");
  });

  test("a departed member's overwrite can still be cleared", async () => {
    const ch = chan("10", "general", { ows: { "42": { type: OverwriteType.Member, deny: P.SendMessages } } });
    const s = setup([ch]);
    const prepared = await prepareOk(s.pctx, { kind: "overwrite.clear", channel: "10", target: { type: "member", id: "42" } });
    await handler("overwrite.clear").apply(s.actx, prepared);
    expect(s.rest.delete).toHaveBeenCalledWith(Routes.channelPermission("10", "42"), { reason: "REASON" });
  });

  test("an unknown member with no overwrite is still rejected", async () => {
    const { pctx } = setup([chan("10", "general")]);
    expect(await prepareErr(pctx, { kind: "overwrite.set", channel: "10", target: { type: "member", id: "42" }, flags: { SendMessages: "deny" } }))
      .toContain("Unknown member");
  });
});

describe("validation", () => {
  test("move apply tolerates null entries from channels.fetch()", async () => {
    const a = chan("61", "a", { rawPosition: 0 });
    const b = chan("62", "b", { rawPosition: 1 });
    const s = setup([a, b]);
    s.guild.channels.fetch = mock(async (id?: string) =>
      id ? s.cache.get(id) ?? null : new Collection<string, unknown>([...s.cache, ["999", null]])) as never;
    const prepared = await prepareOk(s.pctx, { kind: "channel.move", channel: "62", after: null });
    await handler("channel.move").apply(s.actx, prepared);
    expect((s.rest.patch.mock.calls[0][1] as { body: unknown[] }).body).toEqual([{ id: "62", position: 0 }, { id: "61", position: 1 }]);
  });

  test("unknown permission flags are rejected", async () => {
    const { pctx } = setup([chan("10", "general")]);
    const op = { kind: "overwrite.set", channel: "10", target: { type: "role", id: STAFF }, flags: { Bogus: "allow" } } as unknown as Op;
    expect(await prepareErr(pctx, op)).toContain("Unknown permission flag Bogus");
  });

  test("non-integer slowmode and unknown create types are rejected", async () => {
    const { pctx } = setup([chan("10", "general")]);
    expect(await prepareErr(pctx, { kind: "channel.create", name: "c", type: "text", slowmodeSeconds: 1.5 })).toContain("whole number");
    expect(await prepareErr(pctx, { kind: "channel.create", name: "c", type: "toString" as never })).toContain("Unsupported");
    expect(await prepareErr(pctx, { kind: "channel.edit", channel: "10", slowmodeSeconds: 2.5 })).toContain("whole number");
  });

  test("forum tag renames: duplicates and no-ops are rejected", async () => {
    const forum = chan("10", "help", { type: ChannelType.GuildForum, availableTags: [{ id: "1", name: "bug", moderated: false, emoji: null }] });
    const { pctx } = setup([forum]);
    expect(await prepareErr(pctx, { kind: "channel.forumTags", channel: "10", rename: [{ tagId: "1", name: "a" }, { tagId: "1", name: "b" }] }))
      .toContain("only be renamed once");
    expect(await prepareErr(pctx, { kind: "channel.forumTags", channel: "10", rename: [{ tagId: "1", name: "bug" }] })).toContain("No change");
  });

  test("$ref channel errors give an op-specific hint", async () => {
    const { pctx } = setup([]);
    expect(await prepareErr(pctx, { kind: "channel.move", channel: "$ref:x", parent: null })).toContain("parent in its channel.create");
    expect(await prepareErr(pctx, { kind: "channel.sync", channel: "$ref:x" })).toContain("starts synced");
    expect(await prepareErr(pctx, { kind: "channel.forumTags", channel: "$ref:x", add: [{ name: "a" }] })).toContain("later batch");
  });
});
