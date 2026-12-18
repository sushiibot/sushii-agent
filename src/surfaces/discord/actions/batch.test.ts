import { describe, expect, test } from "bun:test";
import { ChannelType, PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import type { Op, OpKind } from "../../../core/tools/serverActions/ops.ts";
import { prepareBatch, typedRefUses } from "./batch.ts";
import type { OpHandler, PrepareContext, PreparedOp } from "./types.ts";

const GUILD_ID = "100";

function makeGuild(channels: Record<string, { type: ChannelType; parentId?: string | null; name?: string }> = {}) {
  const calls: string[] = [];
  const fetched = new Map(Object.entries(channels).map(([id, c]) => [id, { id, parentId: null, name: `ch${id}`, ...c }]));
  const guild = {
    id: GUILD_ID,
    members: { fetchMe: async (opts: unknown) => (calls.push(`fetchMe:${JSON.stringify(opts)}`), { id: "bot" }) },
    roles: { fetch: async () => (calls.push("roles"), new Map()) },
    channels: {
      fetch: async () => (calls.push("channels"), fetched),
      // Stale on purpose: lookups must use the fetch result.
      cache: new Map(),
    },
    autoModerationRules: { cache: new Map([["900", { name: "Spam filter" }]]) },
  };
  return { guild: guild as unknown as Guild, calls };
}

type Seen = { kind: OpKind; index: number; refs: string[]; ctx: PrepareContext };

function fakeHandler(kinds: OpKind[], seen: Seen[] = [], overrides: Partial<Omit<PreparedOp, "dependsOn">> | ((op: Op) => Partial<Omit<PreparedOp, "dependsOn">> | { error: string }) = {}): OpHandler {
  return {
    kinds,
    async prepare(ctx, op, index) {
      seen.push({ kind: op.kind, index, refs: [...ctx.refs.keys()], ctx });
      const extra = typeof overrides === "function" ? overrides(op) : overrides;
      if ("error" in extra) return extra;
      return { index, op, summary: `do ${op.kind}`, detail: [], required: [], toggled: [], warnings: [], snapshot: null, ...extra };
    },
    async apply() {
      return {};
    },
  };
}

const ALL_KINDS: OpKind[] = [
  "channel.create", "channel.edit", "channel.forumTags", "channel.move", "channel.sync", "channel.clone",
  "overwrite.set", "overwrite.clear", "channel.lock", "role.create", "role.edit", "role.move",
  "automod.create", "automod.edit", "server.edit",
];

async function prep(ops: Op[], handlers: OpHandler[] = [fakeHandler(ALL_KINDS)], channels?: Parameters<typeof makeGuild>[0]) {
  return prepareBatch(makeGuild(channels).guild, ops, handlers);
}

function errorsOf(r: Awaited<ReturnType<typeof prepareBatch>>): string[] {
  if (r.ok) throw new Error("expected errors");
  return r.errors;
}

describe("prepareBatch", () => {
  test("refreshes the bot member, roles and channels", async () => {
    const { guild, calls } = makeGuild();
    await prepareBatch(guild, [{ kind: "channel.sync", channel: "1" }], [fakeHandler(ALL_KINDS)]);
    expect(calls).toEqual(['fetchMe:{"force":true}', "roles", "channels"]);
  });

  test("rejects role edits that together remove the bot's Manage Roles", async () => {
    const { guild } = makeGuild();
    const perms = (bits: bigint) => ({ permissions: { bitfield: bits } });
    const roles = new Map([[GUILD_ID, perms(0n)], ["201", perms(PermissionFlagsBits.ManageRoles)], ["202", perms(PermissionFlagsBits.ManageRoles)]]);
    Object.assign(guild, { ownerId: "owner" });
    Object.assign(guild.roles, { fetch: async () => roles });
    Object.assign(guild.members, { fetchMe: async () => ({ id: "bot", roles: { cache: new Map([["201", {}], ["202", {}]]) } }) });
    const one: Op = { kind: "role.edit", role: "201", permissionsRemove: ["ManageRoles"] };
    const two: Op = { kind: "role.edit", role: "202", permissionsRemove: ["ManageRoles"] };
    expect((await prepareBatch(guild, [one], [fakeHandler(ALL_KINDS)])).ok).toBe(true);
    const errors = errorsOf(await prepareBatch(guild, [one, two], [fakeHandler(ALL_KINDS)]));
    expect(errors).toEqual([expect.stringContaining("op 1, op 2 (role.edit): This would remove the bot's ability to manage roles")]);
  });

  test("rejects duplicate ref names", async () => {
    const errors = errorsOf(await prep([
      { kind: "role.create", ref: "staff", name: "Staff" },
      { kind: "channel.create", ref: "staff", name: "staff", type: "text" },
    ]));
    expect(errors).toEqual(['op 2 (channel.create): ref "staff" is already declared by op 1']);
  });

  test("rejects forward references", async () => {
    const errors = errorsOf(await prep([
      { kind: "channel.lock", channel: "1", allowRoles: ["$ref:staff"] },
      { kind: "role.create", ref: "staff", name: "Staff" },
    ]));
    expect(errors).toEqual(["op 1 (channel.lock): $ref:staff is declared by op 2; refs may only point to earlier ops"]);
  });

  test("rejects a self reference as a forward reference", async () => {
    const errors = errorsOf(await prep([{ kind: "channel.create", ref: "a", name: "a", type: "text", parent: "$ref:a" }]));
    expect(errors[0]).toContain("declared by op 1");
  });

  test("rejects undeclared refs anywhere in the op", async () => {
    const errors = errorsOf(await prep([
      { kind: "automod.create", name: "x", trigger: "spam", actions: [{ type: "send_alert_message", channel: "$ref:logs" }] },
    ]));
    expect(errors).toEqual(["op 1 (automod.create): $ref:logs is not declared by any op"]);
  });

  test("rejects a ref of the wrong entity", async () => {
    const errors = errorsOf(await prep([
      { kind: "channel.create", ref: "logs", name: "logs", type: "text" },
      { kind: "channel.lock", channel: "1", allowRoles: ["$ref:logs"] },
      { kind: "role.create", ref: "mod", name: "Mod" },
      { kind: "overwrite.set", channel: "$ref:mod", target: { type: "role", id: "$ref:mod" }, flags: { ViewChannel: "allow" } },
      { kind: "overwrite.clear", channel: "1", target: { type: "member", id: "$ref:mod" } },
    ]));
    expect(errors).toEqual([
      "op 2 (channel.lock): allowRoles[0] must name a role, but $ref:logs is a channel",
      "op 4 (overwrite.set): channel must name a channel, but $ref:mod is a role",
      "op 5 (overwrite.clear): target.id must name a member, but $ref:mod is a role",
    ]);
  });

  test("parent refs must name a category", async () => {
    const errors = errorsOf(await prep([
      { kind: "channel.create", ref: "general", name: "general", type: "text" },
      { kind: "channel.create", name: "sub", type: "text", parent: "$ref:general" },
      { kind: "channel.move", channel: "1", parent: "$ref:general" },
    ]));
    expect(errors).toEqual([
      "op 2 (channel.create): parent must name a category, but $ref:general is not one",
      "op 3 (channel.move): parent must name a category, but $ref:general is not one",
    ]);
  });

  test("does not call handlers when the ref graph is invalid", async () => {
    const seen: Seen[] = [];
    await prep([{ kind: "channel.sync", channel: "$ref:nope" }], [fakeHandler(ALL_KINDS, seen)]);
    expect(seen).toHaveLength(0);
  });

  test("fills dependsOn from every ref in the op and passes only earlier refs", async () => {
    const seen: Seen[] = [];
    const r = await prep([
      { kind: "channel.create", ref: "cat", name: "Staff", type: "category" },
      { kind: "role.create", ref: "mod", name: "Mod" },
      { kind: "channel.create", ref: "logs", name: "logs", type: "text", parent: "$ref:cat", overwrites: [{ target: { type: "role", id: "$ref:mod" }, flags: { ViewChannel: "allow" } }] },
      { kind: "channel.sync", channel: "1" },
    ], [fakeHandler(ALL_KINDS, seen)]);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    expect(r.batch.ops.map((o) => o.dependsOn)).toEqual([[], [], [0, 1], []]);
    expect(seen.map((s) => s.refs)).toEqual([[], ["cat"], ["cat", "mod"], ["cat", "mod", "logs"]]);
  });

  test("RefInfo carries the nearest existing parent and category flag", async () => {
    const seen: Seen[] = [];
    await prep([
      { kind: "channel.create", ref: "cat", name: "Staff", type: "category" },
      { kind: "channel.create", ref: "a", name: "a", type: "text", parent: "$ref:cat" },
      { kind: "channel.create", ref: "b", name: "b", type: "text", parent: "50" },
      { kind: "channel.clone", ref: "c", source: "$ref:b" },
      { kind: "channel.clone", ref: "d", source: "60" },
      { kind: "channel.clone", ref: "e", source: "61", name: "copy" },
      { kind: "channel.sync", channel: "1" },
    ], [fakeHandler(ALL_KINDS, seen)], { "60": { type: ChannelType.GuildText, parentId: "50" }, "61": { type: ChannelType.GuildCategory } });
    const refs = seen[6]!.ctx.refs;
    expect(refs.get("cat")).toMatchObject({ entity: "channel", opIndex: 0, isCategory: true, parentId: undefined });
    expect(refs.get("a")).toMatchObject({ isCategory: false, parentId: undefined });
    expect(refs.get("b")).toMatchObject({ isCategory: false, parentId: "50" });
    expect(refs.get("c")).toMatchObject({ isCategory: false, parentId: "50", opIndex: 3 });
    expect(refs.get("d")).toMatchObject({ isCategory: false, parentId: "50" });
    expect(refs.get("e")).toMatchObject({ isCategory: true, parentId: undefined });
    const label = seen[6]!.ctx.label;
    expect(label("$ref:cat", "channel")).toBe("new #Staff");
    expect(label("$ref:d", "channel")).toBe("new #ch60");
    expect(label("$ref:e", "channel")).toBe("new #copy");
  });

  test("rejects cloning a channel moved earlier in the batch", async () => {
    const r = await prep([
      { kind: "channel.move", channel: "60", parent: "99" },
      { kind: "channel.clone", ref: "c", source: "60" },
    ], [fakeHandler(ALL_KINDS)], { "60": { type: ChannelType.GuildText, parentId: "50" }, "99": { type: ChannelType.GuildCategory } });
    expect(errorsOf(r).join("\n")).toContain("moved earlier in this batch");
  });

  test("label renders ids and refs", async () => {
    const seen: Seen[] = [];
    await prep([
      { kind: "role.create", ref: "mod", name: "Moderators" },
      { kind: "automod.create", ref: "rule", name: "Links", trigger: "spam", actions: [{ type: "block_message" }] },
      { kind: "channel.sync", channel: "1" },
    ], [fakeHandler(ALL_KINDS, seen)]);
    const { label } = seen[2]!.ctx;
    expect(label("5", "channel")).toBe("<#5>");
    expect(label("6", "role")).toBe("<@&6>");
    expect(label(GUILD_ID, "role")).toBe("@everyone");
    expect(label("7", "member")).toBe("<@7>");
    expect(label("$ref:mod", "role")).toBe("new @Moderators");
    expect(label("$ref:rule", "automodRule")).toBe('new rule "Links"');
    expect(label("900", "automodRule")).toBe('rule "Spam filter"');
  });

  test("collects handler errors with op prefixes, including missing handlers and throws", async () => {
    const handlers = [
      fakeHandler(["channel.edit"], [], () => ({ error: "channel not found" })),
      { ...fakeHandler(["channel.sync"]), prepare: async () => { throw new Error("boom\nsecond line"); } },
    ];
    const errors = errorsOf(await prep([
      { kind: "channel.edit", channel: "1", name: "x" },
      { kind: "channel.sync", channel: "2" },
      { kind: "role.edit", role: "3", name: "y" },
    ], handlers));
    expect(errors).toEqual([
      "op 1 (channel.edit): channel not found",
      "op 2 (channel.sync): boom second line",
      "op 3 (role.edit): this kind of change is not supported",
    ]);
  });

  test("caps errors at 20 lines", async () => {
    const ops: Op[] = Array.from({ length: 30 }, (_, i) => ({ kind: "channel.sync", channel: `$ref:missing${i}` }));
    const errors = errorsOf(await prep(ops));
    expect(errors).toHaveLength(20);
    expect(errors[19]).toBe("…and 11 more errors");
  });

  test("merges required per scope and concatenates warnings", async () => {
    const r = await prep([
      { kind: "channel.edit", channel: "1", name: "a" },
      { kind: "role.edit", role: "2", name: "b" },
      { kind: "channel.sync", channel: "1" },
    ], [
      fakeHandler(["channel.edit"], [], { required: [{ scope: { kind: "channel", channelId: "1" }, permissions: ["ManageChannels"] }], warnings: [{ kind: "no_effect", text: "w1" }] }),
      fakeHandler(["role.edit"], [], { required: [{ scope: { kind: "guild" }, permissions: ["ManageRoles"] }], warnings: [{ kind: "risky_grant", text: "w2" }] }),
      fakeHandler(["channel.sync"], [], { required: [{ scope: { kind: "channel", channelId: "1" }, permissions: ["ManageChannels", "ManageRoles"] }, { scope: { kind: "guild" }, permissions: ["ManageRoles"] }] }),
    ]);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    expect(r.batch.required).toEqual([
      { scope: { kind: "channel", channelId: "1" }, permissions: ["ManageChannels", "ManageRoles"] },
      { scope: { kind: "guild" }, permissions: ["ManageRoles"] },
    ]);
    expect(r.batch.warnings.map((w) => w.text)).toEqual(["w1", "w2"]);
    expect(r.batch.ops.map((o) => o.index)).toEqual([0, 1, 2]);
  });

  test("typedRefUses reads only entity fields", () => {
    const uses = typedRefUses({ kind: "channel.create", ref: "x", name: "$ref:name", topic: "$ref:topic", type: "text", parent: "$ref:cat" });
    expect(uses.map((u) => u.value)).toEqual(["$ref:cat"]);
  });

  test("typedRefUses covers every entity field of every op kind", () => {
    const r = "$ref:x";
    const target = { type: "role" as const, id: r };
    const ops: Op[] = [
      { kind: "channel.create", name: "n", type: "text", parent: r, overwrites: [{ target, flags: {} }] },
      { kind: "channel.edit", channel: r },
      { kind: "channel.forumTags", channel: r, tags: [] } as unknown as Op,
      { kind: "channel.move", channel: r, parent: r, after: r },
      { kind: "channel.sync", channel: r },
      { kind: "channel.clone", source: r },
      { kind: "overwrite.set", channel: r, target, flags: {} },
      { kind: "overwrite.clear", channel: r, target },
      { kind: "channel.lock", channel: r, allowRoles: [r] },
      { kind: "role.create", name: "n", below: r, above: r },
      { kind: "role.edit", role: r },
      { kind: "role.move", role: r, below: r, above: r },
      { kind: "automod.create", name: "n", trigger: "spam", actions: [{ type: "send_alert_message", channel: r }], exemptRoles: [r], exemptChannels: [r] },
      { kind: "automod.edit", rule: r, actions: [{ type: "send_alert_message", channel: r }], exemptRolesAdd: [r], exemptRolesRemove: [r], exemptChannelsAdd: [r], exemptChannelsRemove: [r] },
      { kind: "server.edit", systemChannel: r, rulesChannel: r, publicUpdatesChannel: r, safetyAlertsChannel: r, afkChannel: r },
    ];
    const deepCount = (v: unknown): number =>
      typeof v === "string" ? (v === r ? 1 : 0) : v && typeof v === "object" ? Object.values(v).reduce((n: number, x) => n + deepCount(x), 0) : 0;
    expect(new Set(ops.map((o) => o.kind)).size).toBe(ALL_KINDS.length);
    for (const op of ops) expect([op.kind, typedRefUses(op).length]).toEqual([op.kind, deepCount(op)]);
  });

  test("ignores $ref text in free-text fields and the declaration itself", async () => {
    const r = await prep([
      { kind: "channel.create", ref: "logs", name: "$ref:nope", topic: "see $ref:nope", type: "text" },
      { kind: "channel.sync", channel: "1" },
    ]);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    expect(r.batch.ops.map((o) => o.dependsOn)).toEqual([[], []]);
  });

  test("validates ref names", async () => {
    const errors = errorsOf(await prep([
      { kind: "role.create", ref: "$ref:staff", name: "Staff" },
      { kind: "role.create", ref: "two words", name: "x" },
      { kind: "role.create", ref: "", name: "y" },
      { kind: "role.create", ref: "ok_name-1", name: "z" },
    ]));
    expect(errors).toHaveLength(3);
    expect(errors[0]).toStartWith('op 1 (role.create): ref name "$ref:staff" must be');
    expect(errors[1]).toStartWith('op 2 (role.create): ref name "two words"');
    expect(errors[2]).toStartWith("op 3 (role.create)");
  });

  test("reports every ref problem in an op, not only the first kind", async () => {
    const errors = errorsOf(await prep([
      { kind: "role.create", ref: "mod", name: "Mod" },
      { kind: "channel.move", channel: "1", parent: "$ref:mod", after: "$ref:nope" },
    ]));
    expect(errors).toEqual([
      "op 2 (channel.move): parent must name a channel, but $ref:mod is a role",
      "op 2 (channel.move): $ref:nope is not declared by any op",
    ]);
  });

  test("rejects moving a channel created in the same batch", async () => {
    const errors = errorsOf(await prep([
      { kind: "channel.create", ref: "a", name: "a", type: "text" },
      { kind: "channel.move", channel: "$ref:a", parent: "50" },
    ]));
    expect(errors).toEqual(["op 2 (channel.move): $ref:a is created in this batch; set its parent in its create op instead of moving it"]);
  });

  test("rejects a handler scope that names a ref", async () => {
    const errors = errorsOf(await prep([
      { kind: "channel.create", ref: "a", name: "a", type: "text" },
      { kind: "channel.sync", channel: "1" },
    ], [
      fakeHandler(["channel.create"]),
      fakeHandler(["channel.sync"], [], { toggled: [{ scope: { kind: "channel", channelId: "$ref:a" }, bits: ["SendMessages"] }] }),
    ]));
    expect(errors).toEqual(["op 2 (channel.sync): internal error: a permission scope names a channel created in this batch"]);
  });

  test("display names are single-line", async () => {
    const seen: Seen[] = [];
    await prep([
      { kind: "role.create", ref: "r", name: "Mod\n- ✅ fake line" },
      { kind: "channel.sync", channel: "1" },
    ], [fakeHandler(ALL_KINDS, seen)]);
    expect(seen[1]!.ctx.label("$ref:r", "role")).toBe("new @Mod - ✅ fake line");
  });

  test("bot member fetch failure is reported, not thrown", async () => {
    const { guild } = makeGuild();
    (guild.members as unknown as { fetchMe: () => Promise<GuildMember> }).fetchMe = async () => { throw new Error("Missing Access"); };
    const r = await prepareBatch(guild, [{ kind: "channel.sync", channel: "1" }], [fakeHandler(ALL_KINDS)]);
    expect(errorsOf(r)[0]).toContain("Missing Access");
  });
});
