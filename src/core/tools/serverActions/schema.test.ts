import { describe, expect, test } from "bun:test";
import type { Op, OpKind } from "./ops.ts";
import { addOpsToDraft, DRAFT_CAP, draftConflicts, parseOps, type ConflictContext, type DraftTool } from "./schema.ts";

const GUILD = "1000";
const CAT = "2000";
const CHAN = "3000";
const ROLE = "4000";
const RULE = "5000";

const ctx: ConflictContext = { guildId: GUILD, parentOf: (id) => (id === CHAN ? CAT : id === CAT ? null : undefined) };

const GOOD: Record<OpKind, { tool: DraftTool; op: Record<string, unknown> }> = {
  "channel.create": {
    tool: "draft_channel_changes",
    op: { kind: "channel.create", ref: "staff-room", name: "staff", type: "text", parent: CAT, topic: "t", slowmodeSeconds: 5, nsfw: false, overwrites: [{ target: { type: "role", id: GUILD }, flags: { ViewChannel: "deny" } }] },
  },
  "channel.edit": { tool: "draft_channel_changes", op: { kind: "channel.edit", channel: CHAN, name: "general", slowmodeSeconds: 10, defaultAutoArchiveMinutes: 1440, type: "announcement" } },
  "channel.forumTags": { tool: "draft_channel_changes", op: { kind: "channel.forumTags", channel: CHAN, add: [{ name: "bug", moderated: true }], rename: [{ tagId: "77", name: "fixed" }] } },
  "channel.move": { tool: "draft_channel_changes", op: { kind: "channel.move", channel: CHAN, parent: CAT, syncPermissions: false } },
  "channel.sync": { tool: "draft_channel_changes", op: { kind: "channel.sync", channel: CHAN } },
  "channel.clone": { tool: "draft_channel_changes", op: { kind: "channel.clone", source: CHAN, ref: "copy", name: "general-2" } },
  "overwrite.set": { tool: "draft_permission_changes", op: { kind: "overwrite.set", channel: CHAN, target: { type: "role", id: ROLE }, flags: { SendMessages: "allow", AddReactions: "inherit" } } },
  "overwrite.clear": { tool: "draft_permission_changes", op: { kind: "overwrite.clear", channel: CHAN, target: { type: "member", id: "6000" } } },
  "channel.lock": { tool: "draft_permission_changes", op: { kind: "channel.lock", channel: CHAN, allowRoles: [ROLE] } },
  "role.create": { tool: "draft_role_changes", op: { kind: "role.create", ref: "mods", name: "Mods", colors: { primary: 0xff0000, secondary: null }, hoist: true, permissions: ["ManageMessages"], below: ROLE } },
  "role.edit": { tool: "draft_role_changes", op: { kind: "role.edit", role: ROLE, permissionsAdd: ["KickMembers"] } },
  "role.move": { tool: "draft_role_changes", op: { kind: "role.move", role: ROLE, above: "4001" } },
  "automod.create": {
    tool: "draft_automod_changes",
    op: { kind: "automod.create", name: "Links", trigger: "keyword", keywords: ["*discord.gg*"], actions: [{ type: "block_message", customMessage: "no" }, { type: "timeout", durationSeconds: 60 }], exemptRoles: [ROLE] },
  },
  "automod.edit": { tool: "draft_automod_changes", op: { kind: "automod.edit", rule: RULE, keywordsRemove: ["foo"], actions: [{ type: "send_alert_message", channel: CHAN }] } },
  "server.edit": { tool: "draft_server_settings", op: { kind: "server.edit", verificationLevel: "high", systemChannelSuppress: ["join", "setup_tips"], afkTimeoutSeconds: 300 } },
};

const BAD: Record<OpKind, { op: Record<string, unknown>; error: string }> = {
  "channel.create": { op: { kind: "channel.create", name: "x".repeat(101), type: "text" }, error: "ops[0].name: String must contain at most 100 character(s)" },
  "channel.edit": { op: { kind: "channel.edit", channel: CHAN }, error: "ops[0]: must set at least one of" },
  "channel.forumTags": { op: { kind: "channel.forumTags", channel: CHAN, add: [{ name: "x".repeat(21) }] }, error: "ops[0].add[0].name: String must contain at most 20 character(s)" },
  "channel.move": { op: { kind: "channel.move", channel: "#general" }, error: 'ops[0].channel: must be an ID (digits only) or "$ref:<name>"' },
  "channel.sync": { op: { kind: "channel.sync" }, error: "ops[0].channel: Required" },
  "channel.clone": { op: { kind: "channel.clone", source: CHAN, ref: "$ref:copy" }, error: 'ops[0].ref: must be 1-64 letters, digits, "_" or "-"' },
  "overwrite.set": { op: { kind: "overwrite.set", channel: CHAN, target: { type: "role", id: ROLE }, flags: { SendMesages: "allow" } }, error: "ops[0].flags.SendMesages:" },
  "overwrite.clear": { op: { kind: "overwrite.clear", channel: CHAN, target: { type: "group", id: ROLE } }, error: "ops[0].target.type:" },
  "channel.lock": { op: { kind: "channel.lock", channel: CHAN, allowRoles: ["@Staff"] }, error: "ops[0].allowRoles[0]: must be an ID" },
  "role.create": { op: { kind: "role.create", name: "R", above: ROLE, below: "4001" }, error: "ops[0]: set at most one of below / above" },
  "role.edit": { op: { kind: "role.edit", role: ROLE, permissionsAdd: ["Admin"] }, error: "ops[0].permissionsAdd[0]:" },
  "role.move": { op: { kind: "role.move", role: ROLE }, error: "ops[0]: set exactly one of below / above" },
  "automod.create": { op: { kind: "automod.create", name: "x", trigger: "keyword", actions: [] }, error: "ops[0].actions: Array must contain at least 1 element(s)" },
  "automod.edit": { op: { kind: "automod.edit", rule: RULE, actions: [{ type: "timeout", durationSeconds: 0 }] }, error: "ops[0].actions[0].durationSeconds:" },
  "server.edit": { op: { kind: "server.edit", afkTimeoutSeconds: 120 }, error: "ops[0].afkTimeoutSeconds:" },
};

describe("parseOps", () => {
  for (const [kind, { tool, op }] of Object.entries(GOOD)) {
    test(`accepts a valid ${kind}`, () => {
      const r = parseOps(tool, [op]);
      expect(r).toEqual({ ok: true, ops: [op as unknown as Op] });
    });
  }

  for (const [kind, { op, error }] of Object.entries(BAD)) {
    test(`rejects an invalid ${kind}`, () => {
      const r = parseOps(GOOD[kind as OpKind].tool, [op]);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors.join("\n")).toContain(error);
    });
  }

  test("automod presets: at most 3, no repeats", () => {
    const base = { kind: "automod.create", name: "p", trigger: "keyword_preset", actions: [{ type: "block_message" }] };
    expect(parseOps("draft_automod_changes", [{ ...base, presets: ["profanity", "sexual_content", "slurs"] }]).ok).toBe(true);
    const dup = parseOps("draft_automod_changes", [{ ...base, presets: ["slurs", "slurs"] }]);
    expect(!dup.ok && dup.errors.join("\n")).toContain("must not repeat a preset");
    const many = parseOps("draft_automod_changes", [{ ...base, presets: ["slurs", "profanity", "sexual_content", "slurs"] }]);
    expect(!many.ok && many.errors.join("\n")).toContain("presets");
  });

  test("rejects a kind that belongs to another tool and names that tool", () => {
    const r = parseOps("draft_channel_changes", [GOOD["role.create"].op]);
    expect(r).toEqual({ ok: false, errors: ['ops[0].kind: "role.create" belongs to draft_role_changes, not draft_channel_changes'] });
  });

  test("rejects unknown and missing kinds", () => {
    const r = parseOps("draft_server_settings", [{ kind: "server.delete" }, {}, "x"]);
    expect(r).toEqual({ ok: false, errors: ["ops[0].kind: must be one of server.edit", "ops[1].kind: must be one of server.edit", "ops[2]: must be an object"] });
  });

  test("rejects a field from another kind and names its owner", () => {
    const r = parseOps("draft_channel_changes", [{ kind: "channel.edit", channel: CHAN, name: "x", parent: CAT }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toEqual(["ops[0].parent: not a field of channel.edit (used by channel.create, channel.move)"]);
  });

  test("a top-level null always means unset; only \"none\" clears", () => {
    const r = parseOps("draft_channel_changes", [{ kind: "channel.move", channel: CHAN, parent: "none", after: null, syncPermissions: null, name: null }]);
    expect(r).toEqual({ ok: true, ops: [{ kind: "channel.move", channel: CHAN, parent: null }] });
    const s = parseOps("draft_server_settings", [{ kind: "server.edit", verificationLevel: "high", rulesChannel: null, afkChannel: null }]);
    expect(s).toEqual({ ok: true, ops: [{ kind: "server.edit", verificationLevel: "high" }] });
  });

  test("a member target can't be a $ref", () => {
    const r = parseOps("draft_permission_changes", [{ kind: "overwrite.set", channel: CHAN, target: { type: "member", id: "$ref:x" }, flags: { ViewChannel: "allow" } }]);
    expect(r.ok).toBe(false);
  });

  test("strips nulls inside nested objects and arrays, keeping color nulls", () => {
    const r = parseOps("draft_automod_changes", [
      {
        kind: "automod.edit",
        rule: RULE,
        actions: [
          { type: "block_message", customMessage: null, channel: null, durationSeconds: null },
          { type: "timeout", durationSeconds: 60, channel: null, customMessage: null },
        ],
      },
    ]);
    expect(r).toEqual({ ok: true, ops: [{ kind: "automod.edit", rule: RULE, actions: [{ type: "block_message" }, { type: "timeout", durationSeconds: 60 }] }] });
    const tags = parseOps("draft_channel_changes", [{ kind: "channel.forumTags", channel: CHAN, add: [{ name: "bug", emoji: null, moderated: null }], rename: null }]);
    expect(tags).toEqual({ ok: true, ops: [{ kind: "channel.forumTags", channel: CHAN, add: [{ name: "bug" }] }] });
    const role = parseOps("draft_role_changes", [{ kind: "role.edit", role: ROLE, colors: { primary: 1, secondary: null, tertiary: null } }]);
    expect(role).toEqual({ ok: true, ops: [{ kind: "role.edit", role: ROLE, colors: { primary: 1, secondary: null, tertiary: null } }] });
  });

  test('"none" means null for top-level nullable fields only', () => {
    expect(parseOps("draft_channel_changes", [{ kind: "channel.move", channel: CHAN, parent: "none", after: "none" }])).toEqual({
      ok: true,
      ops: [{ kind: "channel.move", channel: CHAN, parent: null, after: null }],
    });
    expect(parseOps("draft_server_settings", [{ kind: "server.edit", afkChannel: "none" }])).toEqual({ ok: true, ops: [{ kind: "server.edit", afkChannel: null }] });
    expect(parseOps("draft_role_changes", [{ kind: "role.edit", role: ROLE, unicodeEmoji: "none" }])).toEqual({ ok: true, ops: [{ kind: "role.edit", role: ROLE, unicodeEmoji: null }] });
    expect(parseOps("draft_channel_changes", [{ kind: "channel.edit", channel: "none", name: "x" }]).ok).toBe(false);
  });

  test("accepts $ref values and rejects malformed ones", () => {
    expect(parseOps("draft_permission_changes", [{ kind: "channel.lock", channel: CHAN, allowRoles: ["$ref:mods"] }]).ok).toBe(true);
    const r = parseOps("draft_permission_changes", [{ kind: "channel.lock", channel: CHAN, allowRoles: ["$ref:bad name"] }]);
    expect(r.ok).toBe(false);
  });

  test("rejects an empty flags object", () => {
    const r = parseOps("draft_permission_changes", [{ kind: "overwrite.set", channel: CHAN, target: { type: "role", id: ROLE }, flags: {} }]);
    expect(r).toEqual({ ok: false, errors: ["ops[0].flags: must set at least one permission flag"] });
  });

  test("reports every bad op in one call", () => {
    const r = parseOps("draft_channel_changes", [GOOD["channel.sync"].op, { kind: "channel.sync" }, { kind: "channel.edit", channel: CHAN }]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors[0]).toStartWith("ops[1].channel");
      expect(r.errors[1]).toStartWith("ops[2]:");
    }
  });
});

describe("addOpsToDraft", () => {
  test("appends parsed ops and reports totals", () => {
    const draft: Op[] = [];
    expect(addOpsToDraft(draft, "draft_channel_changes", [GOOD["channel.sync"].op], ctx)).toEqual({ added: 1, total: 1 });
    expect(addOpsToDraft(draft, "draft_role_changes", [GOOD["role.edit"].op], ctx)).toEqual({ added: 1, total: 2 });
    expect(draft.map((o) => o.kind)).toEqual(["channel.sync", "role.edit"]);
  });

  test("is all-or-nothing", () => {
    const draft: Op[] = [];
    const r = addOpsToDraft(draft, "draft_channel_changes", [GOOD["channel.sync"].op, { kind: "channel.sync" }], ctx);
    expect("error" in r && r.error).toContain("Nothing was added");
    expect(draft).toEqual([]);
  });

  test("rejects a non-array or empty ops", () => {
    expect(addOpsToDraft([], "draft_channel_changes", undefined, ctx)).toEqual({ error: "ops must be a non-empty array of op objects" });
    expect(addOpsToDraft([], "draft_channel_changes", [], ctx)).toEqual({ error: "ops must be a non-empty array of op objects" });
  });

  test(`caps the draft at ${DRAFT_CAP} ops`, () => {
    const draft: Op[] = [];
    const edits = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ kind: "channel.edit", channel: String(from + i), name: "x" }));
    expect(addOpsToDraft(draft, "draft_channel_changes", edits(DRAFT_CAP - 1, 1), ctx)).toEqual({ added: DRAFT_CAP - 1, total: DRAFT_CAP - 1 });
    const over = addOpsToDraft(draft, "draft_channel_changes", edits(2, 100), ctx);
    expect("error" in over && over.error).toContain(`at most ${DRAFT_CAP} ops`);
    expect(draft.length).toBe(DRAFT_CAP - 1);
    expect(addOpsToDraft(draft, "draft_channel_changes", edits(1, 200), ctx)).toEqual({ added: 1, total: DRAFT_CAP });
  });
});

function conflicts(existing: Op[], incoming: Op[]): string[] {
  return draftConflicts(existing, incoming, ctx);
}

describe("draftConflicts", () => {
  test("same-target ops of the same kind conflict", () => {
    const pairs: [Op, Op][] = [
      [{ kind: "server.edit", verificationLevel: "low" }, { kind: "server.edit", afkTimeoutSeconds: 60 }],
      [{ kind: "channel.edit", channel: CHAN, name: "a" }, { kind: "channel.edit", channel: CHAN, topic: "b" }],
      [{ kind: "channel.forumTags", channel: CHAN, add: [{ name: "a" }] }, { kind: "channel.forumTags", channel: CHAN, add: [{ name: "b" }] }],
      [{ kind: "channel.move", channel: CHAN, after: null }, { kind: "channel.move", channel: CHAN, parent: null }],
      [{ kind: "channel.sync", channel: CHAN }, { kind: "channel.sync", channel: CHAN }],
      [{ kind: "overwrite.set", channel: CHAN, target: { type: "role", id: ROLE }, flags: { SendMessages: "allow" } }, { kind: "overwrite.clear", channel: CHAN, target: { type: "role", id: ROLE } }],
      [{ kind: "channel.lock", channel: CHAN }, { kind: "channel.lock", channel: CHAN, unlock: true }],
      [{ kind: "role.edit", role: ROLE, name: "a" }, { kind: "role.edit", role: ROLE, hoist: true }],
      [{ kind: "automod.edit", rule: RULE, enabled: false }, { kind: "automod.edit", rule: RULE, name: "x" }],
    ];
    for (const [a, b] of pairs) {
      const errors = conflicts([a], [b]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("conflicts with draft op #1");
      expect(errors[0]).toContain("combine them into one op");
    }
  });

  test("different targets or different kinds don't conflict", () => {
    expect(conflicts([{ kind: "channel.edit", channel: CHAN, name: "a" }], [{ kind: "channel.edit", channel: "3001", name: "b" }])).toEqual([]);
    expect(conflicts([{ kind: "channel.edit", channel: CHAN, name: "a" }], [{ kind: "channel.move", channel: CHAN, after: null }])).toEqual([]);
    expect(conflicts([{ kind: "role.edit", role: ROLE, name: "a" }], [{ kind: "role.move", role: ROLE, above: "4001" }])).toEqual([]);
    expect(
      conflicts(
        [{ kind: "overwrite.set", channel: CHAN, target: { type: "role", id: ROLE }, flags: { SendMessages: "allow" } }],
        [{ kind: "overwrite.set", channel: CHAN, target: { type: "role", id: "4001" }, flags: { SendMessages: "allow" } }],
      ),
    ).toEqual([]);
  });

  test("checks ops within the same call too", () => {
    const errors = conflicts([], [{ kind: "server.edit", verificationLevel: "low" }, { kind: "server.edit", afkTimeoutSeconds: 60 }]);
    expect(errors).toEqual([expect.stringContaining("ops[1] (server.edit): conflicts with draft op #1")]);
  });

  test("lock conflicts with an @everyone overwrite op in the same channel", () => {
    const everyone: Op = { kind: "overwrite.set", channel: CHAN, target: { type: "role", id: GUILD }, flags: { ViewChannel: "deny" } };
    expect(conflicts([everyone], [{ kind: "channel.lock", channel: CHAN }])).toHaveLength(1);
    expect(conflicts([{ kind: "channel.lock", channel: CHAN }], [{ kind: "overwrite.clear", channel: CHAN, target: { type: "role", id: GUILD } }])).toHaveLength(1);
    expect(conflicts([{ kind: "channel.lock", channel: "3001" }], [everyone])).toEqual([]);
  });

  test("lock conflicts with an overwrite op on one of its allowRoles", () => {
    expect(
      conflicts([{ kind: "channel.lock", channel: CHAN, allowRoles: [ROLE] }], [{ kind: "overwrite.set", channel: CHAN, target: { type: "role", id: ROLE }, flags: { SendMessages: "allow" } }]),
    ).toHaveLength(1);
  });

  test("sync conflicts with overwrite ops on its category, in either order", () => {
    const onCategory: Op = { kind: "overwrite.set", channel: CAT, target: { type: "role", id: ROLE }, flags: { ViewChannel: "allow" } };
    const sync: Op = { kind: "channel.sync", channel: CHAN };
    expect(conflicts([onCategory], [sync])).toEqual([expect.stringContaining("copies category 2000's overwrites")]);
    expect(conflicts([sync], [onCategory])).toHaveLength(1);
    expect(conflicts([sync], [{ kind: "channel.lock", channel: CAT }])).toHaveLength(1);
  });

  test("move with syncPermissions conflicts with overwrite ops on the destination category", () => {
    const onDest: Op = { kind: "overwrite.clear", channel: "2001", target: { type: "role", id: ROLE } };
    expect(conflicts([onDest], [{ kind: "channel.move", channel: CHAN, parent: "2001", syncPermissions: true }])).toHaveLength(1);
    expect(conflicts([onDest], [{ kind: "channel.move", channel: CHAN, parent: "2001" }])).toEqual([]);
    // Omitted parent: the channel's current category.
    expect(conflicts([{ kind: "channel.lock", channel: CAT }], [{ kind: "channel.move", channel: CHAN, after: null, syncPermissions: true }])).toHaveLength(1);
  });

  test("sync conflicts with overwrite ops on the synced channel itself", () => {
    expect(conflicts([{ kind: "channel.sync", channel: CHAN }], [{ kind: "channel.lock", channel: CHAN }])).toEqual([expect.stringContaining("replaces channel 3000's overwrites")]);
  });

  test("a clone can't follow a change to its source's overwrites", () => {
    const clone: Op = { kind: "channel.clone", source: CHAN };
    const writers: Op[] = [
      { kind: "overwrite.set", channel: CHAN, target: { type: "role", id: ROLE }, flags: { ViewChannel: "allow" } },
      { kind: "overwrite.clear", channel: CHAN, target: { type: "role", id: ROLE } },
      { kind: "channel.lock", channel: CHAN },
      { kind: "channel.sync", channel: CHAN },
    ];
    for (const w of writers) expect(conflicts([w], [clone])).toEqual([expect.stringContaining("the clone copies channel 3000's overwrites")]);
    expect(conflicts([{ kind: "channel.edit", channel: CHAN, name: "x" }], [clone])).toEqual([expect.stringContaining("copies channel 3000's settings")]);
    expect(conflicts([clone], [writers[0]!])).toEqual([]);
    expect(conflicts([clone], [{ kind: "channel.edit", channel: CHAN, name: "x" }])).toEqual([]);
  });

  test("ops that can't target a $ref are rejected", () => {
    const refOps: Op[] = [
      { kind: "channel.edit", channel: "$ref:new", name: "x" },
      { kind: "channel.forumTags", channel: "$ref:new", add: [{ name: "x" }] },
      { kind: "channel.move", channel: "$ref:new", after: null },
      { kind: "channel.sync", channel: "$ref:new" },
      { kind: "channel.clone", source: "$ref:new" },
      { kind: "overwrite.set", channel: "$ref:new", target: { type: "role", id: ROLE }, flags: { ViewChannel: "allow" } },
      { kind: "overwrite.clear", channel: "$ref:new", target: { type: "role", id: ROLE } },
      { kind: "channel.lock", channel: "$ref:new" },
      { kind: "role.edit", role: "$ref:new", name: "x" },
      { kind: "role.move", role: "$ref:new", above: ROLE },
      { kind: "automod.edit", rule: "$ref:new", enabled: false },
    ];
    for (const op of refOps) {
      expect(conflicts([], [op])).toEqual([expect.stringContaining("$ref:new is created in this draft")]);
    }
  });

  test("a role.move can't share a draft with another positioned role op", () => {
    const move: Op = { kind: "role.move", role: ROLE, above: "4001" };
    expect(conflicts([move], [{ kind: "role.move", role: "4002", below: "4003" }])).toEqual([expect.stringContaining("submit them as separate requests")]);
    expect(conflicts([{ kind: "role.create", name: "x", above: "4001" }], [move])).toHaveLength(1);
    expect(conflicts([move], [{ kind: "role.create", name: "x", below: "4001" }])).toHaveLength(1);
    expect(conflicts([move], [{ kind: "role.create", name: "x" }])).toEqual([]);
    // Two positioned creates without a move are fine.
    expect(conflicts([{ kind: "role.create", name: "a", above: ROLE }], [{ kind: "role.create", name: "b", below: ROLE }])).toEqual([]);
  });
});
