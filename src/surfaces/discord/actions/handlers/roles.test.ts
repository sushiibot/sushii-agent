import { describe, expect, test } from "bun:test";
import { Collection, PermissionFlagsBits, PermissionsBitField, Routes, type Guild, type GuildMember } from "discord.js";
import type { Op, PermissionFlag, RoleEditOp } from "../../../../core/tools/serverActions/ops.ts";
import { DriftError, PartialError, type ApplyContext, type PrepareContext, type PreparedOp, type RefInfo } from "../types.ts";
import { placeRole, positionsBody, ROLE_LOCKOUT_ERROR, roleEditLockoutError, roleHandlers, sortRoles } from "./roles.ts";

const GUILD = "100";
const MEMBER = "201";
const MOD = "202";
const ADMIN = "203";
const BOT_ROLE = "204";
const OWNER = "205";
const REASON = "sushii-agent #abc · requested by a (1) · approved by b (2)";

interface StubRole {
  id: string;
  rawPosition: number;
  name: string;
  managed: boolean;
  hoist: boolean;
  mentionable: boolean;
  unicodeEmoji: string | null;
  permissions: PermissionsBitField;
  colors: { primaryColor: number; secondaryColor: number | null; tertiaryColor: number | null };
}

function role(id: string, rawPosition: number, opts: Partial<Omit<StubRole, "permissions">> & { perms?: PermissionFlag[] } = {}): StubRole {
  const { perms = [], ...rest } = opts;
  return {
    id,
    rawPosition,
    name: `role-${id}`,
    managed: false,
    hoist: false,
    mentionable: false,
    unicodeEmoji: null,
    colors: { primaryColor: 0, secondaryColor: null, tertiaryColor: null },
    ...rest,
    permissions: new PermissionsBitField(perms.map((f) => PermissionFlagsBits[f])),
  };
}

function setup(opts: { roles?: StubRole[]; features?: string[]; botPerms?: PermissionFlag[]; botRoles?: string[]; shiftOnCreate?: boolean } = {}) {
  // `server` is Discord's truth; `guild.roles.cache` mimics discord.js: fetch() adds copies but never
  // prunes, and create() caches only the new role. Discord puts a new role at position 1 and may or may
  // not shift the others up (`shiftOnCreate`).
  const server = new Collection<string, StubRole>();
  for (const r of opts.roles ?? [
    role(GUILD, 0, { name: "@everyone", perms: ["SendMessages", "ViewChannel"] }),
    role(MEMBER, 1, { perms: ["SendMessages", "EmbedLinks"] }),
    role(MOD, 2),
    role(ADMIN, 3),
    role(BOT_ROLE, 4),
    role(OWNER, 5),
  ]) {
    server.set(r.id, r);
  }
  const cache = new Collection<string, StubRole>();
  for (const r of server.values()) cache.set(r.id, { ...r });
  const botRoles = opts.botRoles ?? [BOT_ROLE];
  const edits: { id: string; options: Record<string, unknown> }[] = [];
  const creates: Record<string, unknown>[] = [];
  const patches: { route: string; options: { body: { id: string; position: number }[]; reason?: string } }[] = [];
  const guild = {
    id: GUILD,
    features: opts.features ?? [],
    roles: {
      cache,
      fetch: async () => {
        const fresh = new Collection<string, StubRole>();
        for (const r of server.values()) {
          fresh.set(r.id, { ...r });
          cache.set(r.id, { ...r });
        }
        return fresh;
      },
      edit: async (id: string, options: Record<string, unknown>) => {
        edits.push({ id, options });
        return server.get(id);
      },
      create: async (options: Record<string, unknown>) => {
        creates.push(options);
        if (opts.shiftOnCreate) for (const r of server.values()) if (r.id !== GUILD) r.rawPosition += 1;
        const created = role("999", 1, { name: String(options.name) });
        server.set(created.id, created);
        cache.set(created.id, { ...created });
        return { ...created };
      },
    },
    client: {
      rest: {
        patch: async (route: string, options: { body: { id: string; position: number }[]; reason?: string }) => {
          const ordered = sortRoles(server.values());
          const top = ordered.filter((r) => botRoles.includes(r.id)).at(-1)!;
          const topIndex = ordered.indexOf(top);
          for (const { id, position } of options.body) {
            const index = ordered.findIndex((r) => r.id === id);
            if (index < 0 || index >= topIndex || position >= top.rawPosition) throw new Error("Missing Permissions (50013)");
          }
          patches.push({ route, options });
          for (const { id, position } of options.body) server.get(id)!.rawPosition = position;
        },
      },
    },
  };
  const me = {
    permissions: new PermissionsBitField((opts.botPerms ?? ["ManageRoles", "ManageMessages", "MentionEveryone", "KickMembers", "EmbedLinks", "SendMessages"]).map((f) => PermissionFlagsBits[f])),
    roles: { cache: new Map(botRoles.map((id) => [id, server.get(id)])) },
  };
  const refs = new Map<string, RefInfo>();
  const prepareCtx: PrepareContext = {
    guild: guild as unknown as Guild,
    me: me as unknown as GuildMember,
    refs,
    label: (ref) => (ref.startsWith("$ref:") ? `new role ${ref.slice(5)}` : `<@&${ref}>`),
  };
  const applyCtx: ApplyContext = {
    guild: guild as unknown as Guild,
    me: me as unknown as GuildMember,
    resolve: (ref) => ref,
    reason: REASON,
  };
  const order = () => sortRoles(server.values()).map((r) => r.id);
  return { server, cache, guild, me, refs, prepareCtx, applyCtx, edits, creates, patches, order };
}

function handler(kind: Op["kind"]) {
  const h = roleHandlers.find((x) => (x.kinds as readonly string[]).includes(kind));
  if (!h) throw new Error(`no handler for ${kind}`);
  return h;
}

async function prepare(ctx: PrepareContext, op: Op): Promise<PreparedOp> {
  const result = await handler(op.kind).prepare(ctx, op as never, 0);
  if ("error" in result) throw new Error(`unexpected error: ${result.error}`);
  return { ...result, dependsOn: [] };
}

async function prepareError(ctx: PrepareContext, op: Op): Promise<string> {
  const result = await handler(op.kind).prepare(ctx, op as never, 0);
  if (!("error" in result)) throw new Error("expected an error");
  return result.error;
}

describe("role.edit", () => {
  test("toggled covers grants and removals, ignores no-op flags", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, {
      kind: "role.edit",
      role: MEMBER,
      permissionsAdd: ["ManageMessages", "MentionEveryone", "SendMessages"],
      permissionsRemove: ["EmbedLinks", "KickMembers"],
    });
    expect(p.required).toEqual([{ scope: { kind: "guild" }, permissions: ["ManageRoles"] }]);
    expect(p.toggled).toHaveLength(1);
    expect(p.toggled[0].scope).toEqual({ kind: "guild" });
    expect([...p.toggled[0].bits].sort()).toEqual(["EmbedLinks", "ManageMessages", "MentionEveryone"]);
    expect(p.hierarchy).toEqual({ roleIds: [MEMBER] });
    expect(p.summary).toBe(`**Edit <@&${MEMBER}>**: can delete messages and ping everyone; can no longer embed links`);
    expect(p.detail).toContainEqual({ kind: "diff", title: "Permissions", lines: ["+ Manage Messages", "+ Mention Everyone", "- Embed Links"] });
    expect(p.warnings.map((w) => w.kind)).toEqual(["risky_grant", "risky_grant"]);
    expect(p.warnings.map((w) => w.text)).toContain(`Lets <@&${MEMBER}> ping the whole server`);
  });

  test("applies with the new bitfield and reason", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: MEMBER, permissionsAdd: ["ManageMessages"], permissionsRemove: ["EmbedLinks"] });
    await handler("role.edit").apply(s.applyCtx, p);
    expect(s.edits).toHaveLength(1);
    expect(s.edits[0].id).toBe(MEMBER);
    expect(s.edits[0].options.reason).toBe(REASON);
    expect(s.edits[0].options.permissions).toBe(PermissionFlagsBits.SendMessages | PermissionFlagsBits.ManageMessages);
    expect(s.edits[0].options).not.toHaveProperty("name");
  });

  test("bot must hold a permission to grant it", async () => {
    const s = setup({ botPerms: ["ManageRoles"] });
    expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: MEMBER, permissionsAdd: ["BanMembers"] })).toContain("Ban Members");
  });

  test("bot ceiling: can't edit its own top role or anything above", async () => {
    const s = setup();
    expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: BOT_ROLE, name: "x" })).toContain("highest role must be above");
    expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: OWNER, name: "x" })).toContain("highest role must be above");
  });

  test("bot ceiling is re-checked at apply", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: ADMIN, name: "Admins" });
    s.server.get(ADMIN)!.rawPosition = 6;
    const err = await handler("role.edit").apply(s.applyCtx, p).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(DriftError);
    expect((err as Error).message).toContain("highest role must be above");
    expect(s.edits).toHaveLength(0);
  });

  test("@everyone: only permissions may change, with a warning", async () => {
    const s = setup();
    for (const op of [
      { name: "all" },
      { colors: { primary: 1 } },
      { hoist: true },
      { mentionable: true },
    ]) {
      expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: GUILD, ...op })).toContain("@everyone");
    }
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: GUILD, permissionsRemove: ["SendMessages"] });
    expect(p.toggled[0].bits).toEqual(["SendMessages"]);
    expect(p.warnings.map((w) => w.kind)).toContain("everyone_changed");
  });

  test("managed roles are refused", async () => {
    const s = setup();
    s.server.get(MOD)!.managed = true;
    expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: MOD, permissionsAdd: ["EmbedLinks"] })).toContain("managed");
  });

  test("colors preserve the existing secondary color", async () => {
    const s = setup({ features: ["ENHANCED_ROLE_COLORS"] });
    s.server.get(MOD)!.colors = { primaryColor: 0x99aab5, secondaryColor: 0x111111, tertiaryColor: null };
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: MOD, colors: { primary: 0x3ba55c } });
    expect(p.detail).toContainEqual({ kind: "text", text: "Color #99AAB5 / #111111 → #3BA55C / #111111" });
    await handler("role.edit").apply(s.applyCtx, p);
    expect(s.edits[0].options.colors).toEqual({ primaryColor: 0x3ba55c, secondaryColor: 0x111111, tertiaryColor: null });
    expect(s.edits[0].options).not.toHaveProperty("color");
  });

  test("colors: explicit null clears the secondary; gradients need the guild feature", async () => {
    const s = setup({ features: ["ENHANCED_ROLE_COLORS"] });
    s.server.get(MOD)!.colors = { primaryColor: 0x99aab5, secondaryColor: 0x111111, tertiaryColor: null };
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: MOD, colors: { primary: 0x3ba55c, secondary: null } });
    expect(p.detail).toContainEqual({ kind: "text", text: "Color #99AAB5 / #111111 → #3BA55C" });

    const plain = setup();
    expect(await prepareError(plain.prepareCtx, { kind: "role.edit", role: MOD, colors: { primary: 1, secondary: 2 } })).toContain("gradient");
  });

  test("colors: a holographic role can't take a new primary without clearing tertiary", async () => {
    const s = setup({ features: ["ENHANCED_ROLE_COLORS"] });
    s.server.get(MOD)!.colors = { primaryColor: 11_127_295, secondaryColor: 16_759_788, tertiaryColor: 16_761_760 };
    expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: MOD, colors: { primary: 0xff0000 } })).toContain("Holographic");
  });

  test("drift: a touched permission changed since the snapshot", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: MEMBER, permissionsAdd: ["ManageMessages"] });
    s.server.get(MEMBER)!.permissions = new PermissionsBitField(PermissionFlagsBits.SendMessages | PermissionFlagsBits.EmbedLinks | PermissionFlagsBits.ManageMessages);
    await expect(handler("role.edit").apply(s.applyCtx, p)).rejects.toBeInstanceOf(DriftError);
    expect(s.edits).toHaveLength(0);
  });

  test("an untouched permission changing is not drift and is preserved", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: MEMBER, permissionsAdd: ["ManageMessages"] });
    s.server.get(MEMBER)!.permissions = new PermissionsBitField(PermissionFlagsBits.SendMessages | PermissionFlagsBits.AttachFiles);
    await handler("role.edit").apply(s.applyCtx, p);
    expect(s.edits[0].options.permissions).toBe(PermissionFlagsBits.SendMessages | PermissionFlagsBits.AttachFiles | PermissionFlagsBits.ManageMessages);
  });

  test("no_effect when nothing would change", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: MEMBER, permissionsAdd: ["SendMessages"] });
    expect(p.toggled).toEqual([]);
    expect(p.warnings.map((w) => w.kind)).toEqual(["no_effect"]);
  });

  test("a $ref target is refused", async () => {
    const s = setup();
    s.refs.set("new", { name: "new", entity: "role", opIndex: 0 });
    expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: "$ref:new", name: "x" })).toContain("role.create");
  });
});

describe("role.move", () => {
  test("hierarchy covers the moved role and the anchor", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, below: ADMIN });
    expect(p.hierarchy).toEqual({ roleIds: [MEMBER, ADMIN] });
    expect(p.toggled).toEqual([]);
    expect(p.summary).toBe(`**Move <@&${MEMBER}>** below <@&${ADMIN}>`);
    expect(p.detail).toContainEqual({ kind: "text", text: `After: below <@&${ADMIN}> · above <@&${MOD}>` });
  });

  test("below: REST body puts the role directly under the anchor, with the reason", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, below: ADMIN });
    await handler("role.move").apply(s.applyCtx, p);
    expect(s.patches).toEqual([
      { route: Routes.guildRoles(GUILD), options: { body: [{ id: MOD, position: 1 }, { id: MEMBER, position: 2 }], reason: REASON } },
    ]);
  });

  test("above: REST body puts the role directly over the anchor", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, above: ADMIN });
    await handler("role.move").apply(s.applyCtx, p);
    expect(s.patches[0].options.body).toEqual([
      { id: MOD, position: 1 },
      { id: ADMIN, position: 2 },
      { id: MEMBER, position: 3 },
    ]);
  });

  test("moving down", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: ADMIN, below: MEMBER });
    await handler("role.move").apply(s.applyCtx, p);
    expect(s.patches[0].options.body).toEqual([
      { id: ADMIN, position: 1 },
      { id: MEMBER, position: 2 },
      { id: MOD, position: 3 },
    ]);
  });

  test("bot ceiling: anchor at or above the bot's top role", async () => {
    const s = setup();
    expect(await prepareError(s.prepareCtx, { kind: "role.move", role: MEMBER, above: BOT_ROLE })).toContain("highest role must be above");
    expect(await prepareError(s.prepareCtx, { kind: "role.move", role: MEMBER, below: OWNER })).toContain("highest role must be above");
  });

  test("@everyone and managed roles can't be moved; nothing goes below @everyone", async () => {
    const s = setup();
    expect(await prepareError(s.prepareCtx, { kind: "role.move", role: GUILD, above: MOD })).toContain("@everyone");
    expect(await prepareError(s.prepareCtx, { kind: "role.move", role: MOD, below: GUILD })).toContain("@everyone");
    s.server.get(MOD)!.managed = true;
    expect(await prepareError(s.prepareCtx, { kind: "role.move", role: MOD, above: ADMIN })).toContain("managed");
  });

  test("exactly one anchor is required", async () => {
    const s = setup();
    expect(await prepareError(s.prepareCtx, { kind: "role.move", role: MEMBER })).toContain("exactly one");
    expect(await prepareError(s.prepareCtx, { kind: "role.move", role: MEMBER, below: MOD, above: ADMIN })).toContain("exactly one");
  });

  test("drift: order between role and anchor changed", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, above: ADMIN });
    s.server.get(MOD)!.rawPosition = 3;
    s.server.get(ADMIN)!.rawPosition = 2;
    await expect(handler("role.move").apply(s.applyCtx, p)).rejects.toBeInstanceOf(DriftError);
    expect(s.patches).toHaveLength(0);
  });

  test("a role created elsewhere is not drift", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, above: ADMIN });
    for (const r of s.server.values()) if (r.id !== GUILD) r.rawPosition += 1;
    s.server.set("300", role("300", 1));
    await handler("role.move").apply(s.applyCtx, p);
    expect(s.patches).toHaveLength(1);
  });

  test("already in place: no write", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, below: MOD });
    expect(p.warnings.map((w) => w.kind)).toEqual(["no_effect"]);
    const out = await handler("role.move").apply(s.applyCtx, p);
    expect(out.note).toBe("already in place");
    expect(s.patches).toHaveLength(0);
  });
});

describe("role.create", () => {
  test("toggles every permission it sets; hierarchy is the anchor", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.create", name: "Helpers", permissions: ["ManageMessages", "EmbedLinks"], below: ADMIN });
    expect(p.toggled).toEqual([{ scope: { kind: "guild" }, bits: ["ManageMessages", "EmbedLinks"] }]);
    expect(p.hierarchy).toEqual({ roleIds: [ADMIN] });
    expect(p.summary).toBe("**Create role** @Helpers: can delete messages and embed links");
    expect(p.detail).toContainEqual({ kind: "text", text: `Placed below <@&${ADMIN}> · above <@&${MOD}>` });
    expect(p.warnings.map((w) => w.kind)).toEqual(["risky_grant"]);
  });

  test("no anchor: no hierarchy entry", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.create", name: "Plain" });
    expect(p.hierarchy).toBeUndefined();
    expect(p.toggled).toEqual([]);
    expect(p.summary).toBe("**Create role** @Plain");
  });

  test("bot ceiling on the anchor", async () => {
    const s = setup();
    expect(await prepareError(s.prepareCtx, { kind: "role.create", name: "x", above: BOT_ROLE })).toContain("highest role must be above");
  });

  test("applies with colors, reason, then places it via REST", async () => {
    const s = setup({ features: ["ENHANCED_ROLE_COLORS"] });
    const p = await prepare(s.prepareCtx, { kind: "role.create", name: "Helpers", colors: { primary: 0xff0000, secondary: 0x00ff00 }, permissions: ["EmbedLinks"], above: MOD });
    const out = await handler("role.create").apply(s.applyCtx, p);
    expect(out.createdId).toBe("999");
    expect(s.creates[0]).toEqual({
      name: "Helpers",
      colors: { primaryColor: 0xff0000, secondaryColor: 0x00ff00 },
      permissions: PermissionFlagsBits.EmbedLinks,
      reason: REASON,
    });
    expect(s.patches[0]).toEqual({
      route: Routes.guildRoles(GUILD),
      options: { body: [{ id: "999", position: 3 }], reason: REASON },
    });
  });

  test("a $ref anchor bounds the hierarchy at @everyone", async () => {
    const s = setup();
    s.refs.set("base", { name: "base", entity: "role", opIndex: 0 });
    const p = await prepare(s.prepareCtx, { kind: "role.create", name: "x", below: "$ref:base" });
    expect(p.hierarchy).toEqual({ roleIds: [GUILD] });
    s.refs.set("chan", { name: "chan", entity: "channel", opIndex: 1 });
    expect(await prepareError(s.prepareCtx, { kind: "role.create", name: "y", below: "$ref:chan" })).toContain("not a role");
  });
});

describe("position helpers", () => {
  test("sortRoles: position, then lower id ranks higher", () => {
    expect(sortRoles([{ id: "5", rawPosition: 1 }, { id: "3", rawPosition: 1 }, { id: "9", rawPosition: 0 }]).map((r) => r.id)).toEqual(["9", "5", "3"]);
  });

  test("placeRole + positionsBody never touch @everyone and only send changes", () => {
    const sorted = [
      { id: GUILD, rawPosition: 0 },
      { id: "a", rawPosition: 1 },
      { id: "b", rawPosition: 2 },
      { id: "c", rawPosition: 3 },
    ];
    const order = placeRole(sorted, sorted[3], "a", "below");
    expect(order.map((r) => r.id)).toEqual([GUILD, "c", "a", "b"]);
    expect(positionsBody(order, { id: "bot", rawPosition: 4 }, GUILD)).toBeNull();
    expect(positionsBody([...order, { id: "bot", rawPosition: 5 }], { id: "bot", rawPosition: 5 }, GUILD)).toEqual([
      { id: "c", position: 1 },
      { id: "a", position: 2 },
      { id: "b", position: 3 },
    ]);
  });
});

describe("positions against live Discord state", () => {
  const X = "206";
  const Y = "207";

  for (const shiftOnCreate of [false, true]) {
    test(`dense guild: create above a mid role fits (create ${shiftOnCreate ? "shifts" : "doesn't shift"} others)`, async () => {
      const s = setup({ shiftOnCreate });
      const p = await prepare(s.prepareCtx, { kind: "role.create", name: "Mid", above: MOD });
      expect(p.detail).toContainEqual({ kind: "text", text: `Placed below <@&${ADMIN}> · above <@&${MOD}>` });
      await handler("role.create").apply(s.applyCtx, p);
      expect(s.order()).toEqual([GUILD, MEMBER, MOD, "999", ADMIN, BOT_ROLE, OWNER]);
      const sent = s.patches[0].options.body;
      expect(sent.map((b) => b.id)).not.toContain(BOT_ROLE);
      expect(sent.map((b) => b.id)).not.toContain(OWNER);
      expect(Math.max(...sent.map((b) => b.position))).toBeLessThan(s.server.get(BOT_ROLE)!.rawPosition);
    });

    test(`dense guild: $ref-anchored create fits (create ${shiftOnCreate ? "shifts" : "doesn't shift"} others)`, async () => {
      const s = setup({ shiftOnCreate });
      s.refs.set("base", { name: "base", entity: "role", opIndex: 0 });
      const base = await prepare(s.prepareCtx, { kind: "role.create", ref: "base", name: "Base", above: MOD });
      const child = await prepare(s.prepareCtx, { kind: "role.create", name: "Child", below: "$ref:base" });
      const { createdId } = await handler("role.create").apply(s.applyCtx, base);
      let next = 1000;
      s.guild.roles.create = (async (options: Record<string, unknown>) => {
        s.creates.push(options);
        if (shiftOnCreate) for (const r of s.server.values()) if (r.id !== GUILD) r.rawPosition += 1;
        const created = role(String(next++), 1, { name: String(options.name) });
        s.server.set(created.id, created);
        return { ...created };
      }) as typeof s.guild.roles.create;
      const ctx = { ...s.applyCtx, resolve: (ref: string) => (ref === "$ref:base" ? createdId! : ref) };
      await handler("role.create").apply(ctx, child);
      expect(s.order()).toEqual([GUILD, MEMBER, MOD, "1000", "999", ADMIN, BOT_ROLE, OWNER]);
    });
  }

  test("dense guild: create directly under the bot doesn't fit and is refused before creating", async () => {
    const s = setup();
    expect(await prepareError(s.prepareCtx, { kind: "role.create", name: "Top", above: ADMIN })).toContain("tied or compressed");
  });

  test("tied positions: packs with the id tiebreak when a dense renumber doesn't fit", async () => {
    const s = setup({ roles: [role(GUILD, 0), role(MEMBER, 1), role(MOD, 1), role(ADMIN, 2), role(BOT_ROLE, 3)] });
    expect(s.order()).toEqual([GUILD, MOD, MEMBER, ADMIN, BOT_ROLE]);
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MOD, above: ADMIN });
    await handler("role.move").apply(s.applyCtx, p);
    expect(s.patches[0].options.body).toEqual([{ id: MOD, position: 2 }]);
    expect(s.order()).toEqual([GUILD, MEMBER, ADMIN, MOD, BOT_ROLE]);
  });

  test("$ref-anchored create in a compressed guild is refused before creating anything", async () => {
    const s = setup({ roles: [role(GUILD, 0), role(MEMBER, 1), role(X, 2), role(BOT_ROLE, 2)] });
    expect(s.order()).toEqual([GUILD, MEMBER, X, BOT_ROLE]);
    s.refs.set("base", { name: "base", entity: "role", opIndex: 0 });
    expect(await prepareError(s.prepareCtx, { kind: "role.create", name: "c", below: "$ref:base" })).toContain("tied or compressed");
  });

  test("$ref-anchored move is refused when it can't fit wherever the new role lands", async () => {
    const s = setup({ roles: [role(GUILD, 0), role(MEMBER, 1), role(MOD, 2), role(ADMIN, 1), role(X, 1), role(BOT_ROLE, 4)] });
    expect(s.order()).toEqual([GUILD, X, ADMIN, MEMBER, MOD, BOT_ROLE]);
    s.refs.set("base", { name: "base", entity: "role", opIndex: 0 });
    // Base can land at position 3 above MOD; X (a larger id than MOD) directly under it would need 3 and push base to 4.
    expect(await prepareError(s.prepareCtx, { kind: "role.move", role: X, below: "$ref:base" })).toContain("tied or compressed");
    await prepare(s.prepareCtx, { kind: "role.move", role: X, above: "$ref:base" });
  });

  test("sparse positions: renumbers only roles below the bot, below its position", async () => {
    const s = setup({
      roles: [role(GUILD, 0), role(MEMBER, 3), role(MOD, 7), role(ADMIN, 10), role(BOT_ROLE, 12), role(OWNER, 20)],
    });
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, above: ADMIN });
    await handler("role.move").apply(s.applyCtx, p);
    // MEMBER already sits at 3, its target, so it isn't sent.
    expect(s.patches[0].options.body).toEqual([
      { id: MOD, position: 1 },
      { id: ADMIN, position: 2 },
    ]);
    expect(s.order()).toEqual([GUILD, MOD, ADMIN, MEMBER, BOT_ROLE, OWNER]);
  });

  test("sparse positions with the order already right: no write", async () => {
    const s = setup({ roles: [role(GUILD, 0), role(MEMBER, 3), role(MOD, 7), role(BOT_ROLE, 12)] });
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, below: MOD });
    expect(p.warnings.map((w) => w.kind)).toEqual(["no_effect"]);
    expect((await handler("role.move").apply(s.applyCtx, p)).note).toBe("already in place");
    expect(s.patches).toHaveLength(0);
  });

  test("tied positions: sorted by id and untied in the body", async () => {
    const s = setup({ roles: [role(GUILD, 0), role(MEMBER, 1), role(MOD, 1), role(ADMIN, 1), role(BOT_ROLE, 4)] });
    expect(s.order()).toEqual([GUILD, ADMIN, MOD, MEMBER, BOT_ROLE]);
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: ADMIN, above: MEMBER });
    await handler("role.move").apply(s.applyCtx, p);
    expect(s.patches[0].options.body).toEqual([
      { id: MEMBER, position: 2 },
      { id: ADMIN, position: 3 },
    ]);
    expect(s.order()).toEqual([GUILD, MOD, MEMBER, ADMIN, BOT_ROLE]);
  });

  test("tied positions that don't fit under the bot are refused", async () => {
    const s = setup({ roles: [role(GUILD, 0), role(MEMBER, 1), role(MOD, 1), role(ADMIN, 1), role(BOT_ROLE, 2)] });
    expect(await prepareError(s.prepareCtx, { kind: "role.move", role: ADMIN, above: MEMBER })).toContain("tied or compressed");
  });

  test("drift: the anchor moved across its insertion-side neighbour", async () => {
    const s = setup({ roles: [role(GUILD, 0), role(MEMBER, 1), role(MOD, 2), role(ADMIN, 3), role(X, 4), role(Y, 5), role(BOT_ROLE, 6)] });
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, above: ADMIN });
    s.server.get(ADMIN)!.rawPosition = 4;
    s.server.get(X)!.rawPosition = 3;
    await expect(handler("role.move").apply(s.applyCtx, p)).rejects.toBeInstanceOf(DriftError);
    expect(s.patches).toHaveLength(0);
  });

  test("batch: a second move to the same anchor is drift after the first", async () => {
    const s = setup({ roles: [role(GUILD, 0), role(MEMBER, 1), role(MOD, 2), role(ADMIN, 3), role(X, 4), role(BOT_ROLE, 5)] });
    const first = await prepare(s.prepareCtx, { kind: "role.move", role: X, below: ADMIN });
    const second = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, below: ADMIN });
    await handler("role.move").apply(s.applyCtx, first);
    await expect(handler("role.move").apply(s.applyCtx, second)).rejects.toBeInstanceOf(DriftError);
    expect(s.patches).toHaveLength(1);
  });

  test("batch: a create after a move to the same anchor is drift", async () => {
    const s = setup({ roles: [role(GUILD, 0), role(MEMBER, 1), role(MOD, 2), role(ADMIN, 3), role(X, 4), role(BOT_ROLE, 5)] });
    const move = await prepare(s.prepareCtx, { kind: "role.move", role: X, below: ADMIN });
    const create = await prepare(s.prepareCtx, { kind: "role.create", name: "c", below: ADMIN });
    await handler("role.move").apply(s.applyCtx, move);
    await expect(handler("role.create").apply(s.applyCtx, create)).rejects.toBeInstanceOf(DriftError);
    expect(s.creates).toHaveLength(0);
  });

  const SPREAD = () => [role(GUILD, 0), role(MEMBER, 1), role(MOD, 2), role(ADMIN, 3), role(X, 4), role(Y, 5), role(BOT_ROLE, 6)];

  test("drift: move anchor promoted across roles outside the window, relative order kept", async () => {
    const s = setup({ roles: SPREAD() });
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, below: ADMIN });
    s.server.get(ADMIN)!.rawPosition = 5;
    s.server.get(X)!.rawPosition = 3;
    s.server.get(Y)!.rawPosition = 4;
    expect(s.order()).toEqual([GUILD, MEMBER, MOD, X, Y, ADMIN, BOT_ROLE]);
    await expect(handler("role.move").apply(s.applyCtx, p)).rejects.toBeInstanceOf(DriftError);
    expect(s.patches).toHaveLength(0);
  });

  test("drift: create anchor promoted across roles outside the window", async () => {
    const s = setup({ roles: SPREAD() });
    const p = await prepare(s.prepareCtx, { kind: "role.create", name: "c", below: ADMIN });
    s.server.get(ADMIN)!.rawPosition = 5;
    s.server.get(X)!.rawPosition = 3;
    s.server.get(Y)!.rawPosition = 4;
    await expect(handler("role.create").apply(s.applyCtx, p)).rejects.toBeInstanceOf(DriftError);
    expect(s.creates).toHaveLength(0);
  });

  test("drift: create neighbour deleted and anchor promoted", async () => {
    const s = setup({ roles: SPREAD() });
    const p = await prepare(s.prepareCtx, { kind: "role.create", name: "c", below: ADMIN });
    s.server.delete(MOD);
    s.server.get(ADMIN)!.rawPosition = 5;
    s.server.get(X)!.rawPosition = 3;
    s.server.get(Y)!.rawPosition = 4;
    await expect(handler("role.create").apply(s.applyCtx, p)).rejects.toBeInstanceOf(DriftError);
    expect(s.creates).toHaveLength(0);
  });

  test("drift: a no_effect move whose anchor was promoted is not applied", async () => {
    const s = setup({ roles: SPREAD() });
    const p = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, below: MOD });
    expect(p.warnings.map((w) => w.kind)).toEqual(["no_effect"]);
    s.server.get(MOD)!.rawPosition = 5;
    s.server.get(ADMIN)!.rawPosition = 2;
    s.server.get(X)!.rawPosition = 3;
    s.server.get(Y)!.rawPosition = 4;
    expect(s.order()).toEqual([GUILD, MEMBER, ADMIN, X, Y, MOD, BOT_ROLE]);
    await expect(handler("role.move").apply(s.applyCtx, p)).rejects.toBeInstanceOf(DriftError);
    expect(s.patches).toHaveLength(0);
  });

  test("$ref-anchored move: the batch's new role landing next to the moved role isn't drift", async () => {
    const s = setup({ roles: SPREAD() });
    s.refs.set("base", { name: "base", entity: "role", opIndex: 0 });
    const create = await prepare(s.prepareCtx, { kind: "role.create", ref: "base", name: "Base", below: MOD });
    const move = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, above: "$ref:base" });
    const { createdId } = await handler("role.create").apply(s.applyCtx, create);
    const ctx = { ...s.applyCtx, resolve: (ref: string) => (ref === "$ref:base" ? createdId! : ref) };
    await handler("role.move").apply(ctx, move);
    expect(s.order()).toEqual([GUILD, "999", MEMBER, MOD, ADMIN, X, Y, BOT_ROLE]);
  });

  test("drift: $ref-anchored move whose role was moved since the snapshot", async () => {
    const s = setup({ roles: SPREAD() });
    s.refs.set("base", { name: "base", entity: "role", opIndex: 0 });
    const create = await prepare(s.prepareCtx, { kind: "role.create", ref: "base", name: "Base", above: MOD });
    const move = await prepare(s.prepareCtx, { kind: "role.move", role: X, above: "$ref:base" });
    s.server.get(X)!.rawPosition = 5;
    s.server.get(Y)!.rawPosition = 4;
    const { createdId } = await handler("role.create").apply(s.applyCtx, create);
    const ctx = { ...s.applyCtx, resolve: (ref: string) => (ref === "$ref:base" ? createdId! : ref) };
    await expect(handler("role.move").apply(ctx, move)).rejects.toBeInstanceOf(DriftError);
    expect(s.patches).toHaveLength(1);
  });

  test("move with a $ref anchor places next to the role created earlier", async () => {
    const s = setup();
    s.refs.set("base", { name: "base", entity: "role", opIndex: 0 });
    const create = await prepare(s.prepareCtx, { kind: "role.create", ref: "base", name: "Base", above: MOD });
    const move = await prepare(s.prepareCtx, { kind: "role.move", role: MEMBER, above: "$ref:base" });
    expect(move.hierarchy).toEqual({ roleIds: [MEMBER] });
    const { createdId } = await handler("role.create").apply(s.applyCtx, create);
    const ctx = { ...s.applyCtx, resolve: (ref: string) => (ref === "$ref:base" ? createdId! : ref) };
    await handler("role.move").apply(ctx, move);
    expect(s.order()).toEqual([GUILD, MOD, "999", MEMBER, ADMIN, BOT_ROLE, OWNER]);
  });
});

describe("role edge cases", () => {
  test("a role deleted on Discord but still cached is treated as gone", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: MOD, name: "Mods" });
    s.server.delete(MOD);
    expect(s.cache.has(MOD)).toBe(true);
    await expect(handler("role.edit").apply(s.applyCtx, p)).rejects.toBeInstanceOf(DriftError);
    expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: MOD, name: "x" })).toContain("doesn't exist");
    expect(await prepareError(s.prepareCtx, { kind: "role.move", role: MEMBER, above: MOD })).toContain("doesn't exist");
  });

  test("bot must hold a permission to remove it too", async () => {
    const s = setup({ botPerms: ["ManageRoles"] });
    expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: MEMBER, permissionsRemove: ["EmbedLinks"] })).toContain("Embed Links");
  });

  test("Administrator bypasses the bot's permission check", async () => {
    const s = setup({ botPerms: ["Administrator"] });
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: MEMBER, permissionsRemove: ["EmbedLinks"], permissionsAdd: ["BanMembers"] });
    expect([...p.toggled[0].bits].sort()).toEqual(["BanMembers", "EmbedLinks"]);
  });

  test("the same flag can't be added and removed", async () => {
    const s = setup();
    expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: MEMBER, permissionsAdd: ["EmbedLinks"], permissionsRemove: ["EmbedLinks"] })).toContain("both");
  });

  test("$ref anchor: the bot must be above @everyone", async () => {
    const s = setup({ botRoles: [] });
    s.refs.set("base", { name: "base", entity: "role", opIndex: 0 });
    expect(await prepareError(s.prepareCtx, { kind: "role.create", name: "x", above: "$ref:base" })).toContain("highest role must be above");
  });

  test("create drift: the anchor moved across its insertion-side neighbour", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.create", name: "x", below: ADMIN });
    s.server.get(ADMIN)!.rawPosition = 2;
    s.server.get(MOD)!.rawPosition = 3;
    await expect(handler("role.create").apply(s.applyCtx, p)).rejects.toBeInstanceOf(DriftError);
    expect(s.creates).toHaveLength(0);
  });

  test("create: a role created by someone else is not drift", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.create", name: "x", below: ADMIN });
    for (const r of s.server.values()) if (r.id !== GUILD) r.rawPosition += 1;
    s.server.set("300", role("300", 1));
    await handler("role.create").apply(s.applyCtx, p);
    expect(s.order()).toEqual([GUILD, "300", MEMBER, MOD, "999", ADMIN, BOT_ROLE, OWNER]);
  });

  test("create: a placement failure is partial and carries the created role", async () => {
    const s = setup();
    s.guild.client.rest.patch = async () => {
      throw new Error("boom");
    };
    const p = await prepare(s.prepareCtx, { kind: "role.create", name: "x", above: MOD });
    const err = await handler("role.create").apply(s.applyCtx, p).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PartialError);
    expect((err as PartialError).createdId).toBe("999");
    expect((err as Error).message).toBe(`created <@&999> but couldn't place it above <@&${MOD}>: boom`);
  });

  test("role edits that together strip the bot's Manage Roles are rejected", () => {
    const s = setup({
      roles: [
        role(GUILD, 0, { name: "@everyone" }),
        role(MEMBER, 1, { perms: ["ManageRoles"] }),
        role(MOD, 2, { perms: ["ManageRoles", "KickMembers"] }),
        role(BOT_ROLE, 4, { perms: ["Administrator"] }),
      ],
      botRoles: [MEMBER, MOD, BOT_ROLE],
    });
    Object.assign(s.me, { id: "bot" });
    const lookup = { get: (id: string) => s.server.get(id) };
    const g = s.guild as unknown as Guild;
    const m = s.me as unknown as GuildMember;
    const dropMember: RoleEditOp = { kind: "role.edit", role: MEMBER, permissionsRemove: ["ManageRoles"] };
    const dropMod: RoleEditOp = { kind: "role.edit", role: MOD, permissionsRemove: ["ManageRoles"] };
    const dropAdmin: RoleEditOp = { kind: "role.edit", role: BOT_ROLE, permissionsRemove: ["Administrator"] };
    expect(roleEditLockoutError(g, m, lookup, [dropMember, dropMod])).toBeNull();
    expect(roleEditLockoutError(g, m, lookup, [dropAdmin])).toBeNull();
    expect(roleEditLockoutError(g, m, lookup, [dropMember, dropMod, dropAdmin])).toBe(ROLE_LOCKOUT_ERROR);
    const grantBot: RoleEditOp = { kind: "role.edit", role: BOT_ROLE, permissionsAdd: ["ManageRoles"] };
    expect(roleEditLockoutError(g, m, lookup, [grantBot, dropMember, dropMod, dropAdmin])).toBeNull();
    expect(roleEditLockoutError(g, m, lookup, [dropMember, dropMod, dropAdmin, grantBot])).toBe(ROLE_LOCKOUT_ERROR);
    (s.guild as { ownerId?: string }).ownerId = "bot";
    expect(roleEditLockoutError(g, m, lookup, [dropMember, dropMod, dropAdmin])).toBeNull();
  });

  test("apply refuses an edit that would strip the bot's last Manage Roles source", async () => {
    const s = setup({ roles: [role(GUILD, 0, { name: "@everyone" }), role(MOD, 2, { perms: ["ManageRoles"] }), role(BOT_ROLE, 4)], botRoles: [MOD, BOT_ROLE] });
    Object.assign(s.me, { id: "bot" });
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: MOD, permissionsRemove: ["ManageRoles"] });
    await expect(handler("role.edit").apply(s.applyCtx, p)).rejects.toThrow("ability to manage roles");
    expect(s.edits).toHaveLength(0);
  });

  test("edit with nothing to change makes no API call", async () => {
    const s = setup();
    const p = await prepare(s.prepareCtx, { kind: "role.edit", role: MEMBER, permissionsAdd: ["SendMessages"], name: `role-${MEMBER}` });
    expect((await handler("role.edit").apply(s.applyCtx, p)).note).toBe("already up to date");
    expect(s.edits).toHaveLength(0);
  });

  test("colors must be integers in 0..0xFFFFFF", async () => {
    const s = setup({ features: ["ENHANCED_ROLE_COLORS"] });
    for (const colors of [{ primary: -1 }, { primary: 0x1000000 }, { primary: 1.5 }, { primary: 1, secondary: 0x1000000 }]) {
      expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: MOD, colors })).toContain("0xFFFFFF");
      expect(await prepareError(s.prepareCtx, { kind: "role.create", name: "x", colors })).toContain("0xFFFFFF");
    }
    await prepare(s.prepareCtx, { kind: "role.edit", role: MOD, colors: { primary: 0xffffff } });
  });

  test("a preserved secondary color needs ENHANCED_ROLE_COLORS", async () => {
    const s = setup();
    s.server.get(MOD)!.colors = { primaryColor: 0x99aab5, secondaryColor: 0x111111, tertiaryColor: null };
    expect(await prepareError(s.prepareCtx, { kind: "role.edit", role: MOD, colors: { primary: 0x3ba55c } })).toContain("gradient");
    await prepare(s.prepareCtx, { kind: "role.edit", role: MOD, colors: { primary: 0x3ba55c, secondary: null } });
  });
});
