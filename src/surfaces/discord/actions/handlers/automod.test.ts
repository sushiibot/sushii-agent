import { describe, expect, test } from "bun:test";
import {
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleKeywordPresetType,
  AutoModerationRuleTriggerType,
  ChannelType,
  Collection,
  PermissionFlagsBits,
  PermissionsBitField,
  type Guild,
  type GuildMember,
} from "discord.js";
import type { AutomodCreateOp, AutomodEditOp } from "../../../../core/tools/serverActions/ops.ts";
import { DriftError, type ApplyContext, type PrepareContext, type PreparedOp, type RefInfo } from "../types.ts";
import { AUTOMOD_LIMITS, automodHandlers, mergeList, neighborDiff } from "./automod.ts";

interface RuleData {
  id: string;
  name: string;
  enabled: boolean;
  triggerType: AutoModerationRuleTriggerType;
  keywordFilter?: string[];
  regexPatterns?: string[];
  allowList?: string[];
  actions?: { type: AutoModerationActionType; metadata?: { channelId?: string; durationSeconds?: number; customMessage?: string } }[];
  exemptRoles?: string[];
  exemptChannels?: string[];
}

function makeRule(d: RuleData) {
  return {
    id: d.id,
    name: d.name,
    enabled: d.enabled,
    triggerType: d.triggerType,
    triggerMetadata: {
      keywordFilter: [...(d.keywordFilter ?? [])],
      regexPatterns: [...(d.regexPatterns ?? [])],
      presets: [] as number[],
      allowList: [...(d.allowList ?? [])],
      mentionTotalLimit: null,
      mentionRaidProtectionEnabled: false,
    },
    actions: (d.actions ?? [{ type: AutoModerationActionType.BlockMessage }]).map((a) => ({
      type: a.type,
      metadata: { channelId: a.metadata?.channelId ?? null, durationSeconds: a.metadata?.durationSeconds ?? null, customMessage: a.metadata?.customMessage ?? null },
    })),
    exemptRoles: new Collection((d.exemptRoles ?? []).map((id) => [id, undefined])),
    exemptChannels: new Collection((d.exemptChannels ?? []).map((id) => [id, undefined])),
  };
}

interface Env {
  guild: Guild;
  rules: Map<string, ReturnType<typeof makeRule>>;
  creates: Record<string, unknown>[];
  edits: { id: string; opts: Record<string, unknown> }[];
  fetchError?: Error;
}

function makeEnv(rules: RuleData[] = []): Env {
  const env: Env = { guild: undefined as unknown as Guild, rules: new Map(), creates: [], edits: [] };
  for (const r of rules) env.rules.set(r.id, makeRule(r));
  const channels = new Map<string, { id: string; type: ChannelType }>([
    ["c-text", { id: "c-text", type: ChannelType.GuildText }],
    ["c-voice", { id: "c-voice", type: ChannelType.GuildVoice }],
    ["c-cat", { id: "c-cat", type: ChannelType.GuildCategory }],
  ]);
  const roles = new Map<string, { id: string }>([["r-mod", { id: "r-mod" }], ["r-vip", { id: "r-vip" }]]);
  env.guild = {
    id: "g1",
    channels: { cache: channels },
    roles: { cache: roles },
    autoModerationRules: {
      async fetch(opts?: { autoModerationRule: string; force?: boolean }) {
        if (!opts) return new Collection([...env.rules.entries()]);
        if (env.fetchError) throw env.fetchError;
        const rule = env.rules.get(opts.autoModerationRule);
        if (!rule) throw Object.assign(new Error("Unknown Auto Moderation Rule"), { code: 0, status: 404 });
        return rule;
      },
      async create(opts: Record<string, unknown>) {
        env.creates.push(opts);
        return { id: "new-rule" };
      },
      async edit(id: string, opts: Record<string, unknown>) {
        env.edits.push({ id, opts });
        return env.rules.get(id);
      },
    },
  } as unknown as Guild;
  return env;
}

function me(perms: bigint[] = [PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ModerateMembers]): GuildMember {
  return { permissions: new PermissionsBitField(perms) } as unknown as GuildMember;
}

function prepCtx(env: Env, opts: { member?: GuildMember; refs?: Map<string, RefInfo> } = {}): PrepareContext {
  return { guild: env.guild, me: opts.member ?? me(), refs: opts.refs ?? new Map(), label: (ref) => ref };
}

function applyCtx(env: Env, opts: { member?: GuildMember; refs?: Record<string, string> } = {}): ApplyContext {
  return {
    guild: env.guild,
    me: opts.member ?? me(),
    resolve: (ref) => opts.refs?.[ref] ?? ref,
    reason: "sushii-agent #abc · requested by a (1) · approved by b (2)",
  };
}

const [createHandler, editHandler] = automodHandlers;

async function prepare(env: Env, op: AutomodCreateOp | AutomodEditOp, ctx = prepCtx(env)) {
  const handler = op.kind === "automod.create" ? createHandler : editHandler;
  return handler.prepare(ctx, op, 0);
}

async function prepareOk(env: Env, op: AutomodCreateOp | AutomodEditOp, ctx = prepCtx(env)): Promise<PreparedOp> {
  const r = await prepare(env, op, ctx);
  if ("error" in r) throw new Error(`unexpected error: ${r.error}`);
  return { ...r, dependsOn: [] };
}

async function prepareErr(env: Env, op: AutomodCreateOp | AutomodEditOp, ctx = prepCtx(env)): Promise<string> {
  const r = await prepare(env, op, ctx);
  if (!("error" in r)) throw new Error("expected an error");
  return r.error;
}

const keywordRule: RuleData = {
  id: "rule1",
  name: "Scam links",
  enabled: true,
  triggerType: AutoModerationRuleTriggerType.Keyword,
  keywordFilter: ["discord-nitro", "free-nitro", "steamgift"],
};

function baseCreate(over: Partial<AutomodCreateOp> = {}): AutomodCreateOp {
  return { kind: "automod.create", name: "Scams", trigger: "keyword", keywords: ["scam"], actions: [{ type: "block_message" }], ...over };
}

const many = (n: number, prefix = "k") => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe("mergeList", () => {
  test("case-insensitive add/remove with duplicate counts", () => {
    const m = mergeList(["Foo", "bar"], ["FOO", "baz"], ["BAR", "gone"]);
    expect(m.result).toEqual(["Foo", "baz"]);
    expect(m.added).toEqual(["baz"]);
    expect(m.removed).toEqual(["bar"]);
    expect(m.alreadyPresent).toBe(1);
    expect(m.alreadyGone).toBe(1);
  });
});

describe("neighborDiff", () => {
  test("shows changed entries with two neighbours and gap markers", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const lines = neighborDiff(before, ["dd"], ["h"], true);
    expect(lines).toEqual(["  ...", "  c", "  d", "+ dd", "  e", "  f", "  g", "- h"]);
    expect(lines.every((l) => /^[+\- ] /.test(l))).toBe(true);
  });
});

describe("automod.edit keyword merge", () => {
  test("prepare summarises added keywords and reports duplicates", async () => {
    const env = makeEnv([keywordRule]);
    const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["dlscord", "Free-Nitro", "nitro-drop", "steamcommunlty"] });
    expect(prepared.summary).toBe("**Add 3 automod keywords** to Scam links: `dlscord` `nitro-drop` `steamcommunlty`");
    const diff = prepared.detail.find((d) => d.kind === "diff");
    expect(diff?.kind === "diff" && diff.lines).toContain("+ dlscord");
    expect(prepared.detail.some((d) => d.kind === "text" && d.text === "Rule: 3 → 6 keywords")).toBe(true);
    expect(prepared.detail.some((d) => d.kind === "text" && d.text.includes("1 already present"))).toBe(true);
    expect(prepared.required).toEqual([{ scope: { kind: "guild" }, permissions: ["ManageGuild"] }]);
  });

  test("summary truncates to five inline keywords", async () => {
    const env = makeEnv([keywordRule]);
    const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: many(8, "x") });
    expect(prepared.summary).toEndWith("`x4` +3 more");
  });

  test("apply writes exactly the previewed lists", async () => {
    const env = makeEnv([keywordRule]);
    const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["dlscord", "Free-Nitro"], keywordsRemove: ["steamgift"] });
    const ctx = applyCtx(env);
    const out = await editHandler.apply(ctx, prepared);
    expect(env.edits).toHaveLength(1);
    const meta = env.edits[0].opts.triggerMetadata as { keywordFilter: string[]; regexPatterns: string[]; allowList: string[] };
    expect(meta.keywordFilter).toEqual(["discord-nitro", "free-nitro", "dlscord"]);
    expect(meta.regexPatterns).toEqual([]);
    expect(meta.allowList).toEqual([]);
    expect(env.edits[0].opts.reason).toBe(ctx.reason);
    expect(out.note).toBe("1 already present");
  });

  test("any change to the rule's lists, actions, enabled flag or exemptions since prepare is drift", async () => {
    const mutations: ((r: ReturnType<typeof makeRule>) => void)[] = [
      (r) => r.triggerMetadata.keywordFilter.push("NEW1"),
      (r) => (r.triggerMetadata.regexPatterns = ["x+"]),
      (r) => (r.triggerMetadata.allowList = ["ok"]),
      (r) => (r.actions = []),
      (r) => (r.enabled = !r.enabled),
      (r) => r.exemptRoles.set("r-vip", undefined),
      (r) => r.exemptChannels.set("c-text", undefined),
      (r) => (r.triggerMetadata.presets = [1]),
    ];
    for (const mutate of mutations) {
      const env = makeEnv([keywordRule]);
      const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["new1"] });
      mutate(env.rules.get("rule1")!);
      await expect(editHandler.apply(applyCtx(env), prepared)).rejects.toThrow(/changed since the card was posted/);
      expect(env.edits).toHaveLength(0);
    }
  });

  test("a reordered list or action set is not drift", async () => {
    const actions = [{ type: AutoModerationActionType.BlockMessage }, { type: AutoModerationActionType.SendAlertMessage, metadata: { channelId: "c-text" } }];
    const env = makeEnv([{ ...keywordRule, actions }]);
    const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["new1"] });
    const live = env.rules.get("rule1")!;
    live.triggerMetadata.keywordFilter = [...live.triggerMetadata.keywordFilter].reverse();
    live.actions = [...live.actions].reverse();
    await editHandler.apply(applyCtx(env), prepared);
    expect(env.edits).toHaveLength(1);
  });

  test("the same entry in an add and a remove list is rejected", async () => {
    const env = makeEnv([{ ...keywordRule, exemptRoles: ["r-vip"] }]);
    const cases: Partial<AutomodEditOp>[] = [
      { keywordsAdd: ["Spam"], keywordsRemove: ["spam"] },
      { regexAdd: ["a+"], regexRemove: ["a+"] },
      { allowAdd: ["ok"], allowRemove: ["OK"] },
      { exemptRolesAdd: ["r-mod"], exemptRolesRemove: ["r-mod"] },
      { exemptChannelsAdd: ["c-text"], exemptChannelsRemove: ["c-text"] },
    ];
    for (const fields of cases) {
      const res = await prepare(env, { kind: "automod.edit", rule: "rule1", ...fields });
      expect("error" in res && res.error).toContain("can't be in both");
    }
  });

  test("removal summary", async () => {
    const env = makeEnv([keywordRule]);
    const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", keywordsRemove: ["STEAMGIFT", "free-nitro"] });
    expect(prepared.summary).toBe("**Remove 2 automod keywords** from Scam links: `free-nitro` `steamgift`");
  });

  test("backticks in keywords cannot break the card", async () => {
    const env = makeEnv([keywordRule]);
    const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["a`b"] });
    expect(prepared.summary).not.toContain("a`b");
  });
});

describe("automod.edit drift", () => {
  test("name/enabled/actions/exempt changes throw DriftError without writing", async () => {
    const cases: [Partial<AutomodEditOp>, (r: ReturnType<typeof makeRule>) => void][] = [
      [{ name: "New" }, (r) => (r.name = "Renamed")],
      [{ enabled: false }, (r) => (r.enabled = false)],
      [{ actions: [{ type: "block_message" }] }, (r) => (r.actions = [])],
      [{ exemptRolesAdd: ["r-mod"] }, (r) => r.exemptRoles.set("r-vip", undefined)],
      [{ exemptChannelsAdd: ["c-text"] }, (r) => r.exemptChannels.set("c-voice", undefined)],
    ];
    for (const [fields, mutate] of cases) {
      const env = makeEnv([keywordRule]);
      const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", ...fields });
      mutate(env.rules.get("rule1")!);
      await expect(editHandler.apply(applyCtx(env), prepared)).rejects.toBeInstanceOf(DriftError);
      expect(env.edits).toHaveLength(0);
    }
  });

  test("exempt add resolves refs and merges with live list", async () => {
    const env = makeEnv([{ ...keywordRule, exemptRoles: ["r-vip"] }]);
    const refs = new Map<string, RefInfo>([["staff", { name: "staff", entity: "role", opIndex: 0 }]]);
    const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", exemptRolesAdd: ["$ref:staff"] }, prepCtx(env, { refs }));
    await editHandler.apply(applyCtx(env, { refs: { "$ref:staff": "r-new" } }), prepared);
    expect(env.edits[0].opts.exemptRoles).toEqual(["r-vip", "r-new"]);
  });
});

describe("automod limits", () => {
  test("keywords: count and length", async () => {
    const env = makeEnv([{ ...keywordRule, keywordFilter: many(999) }]);
    expect(await prepareErr(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["a", "b"] })).toContain("1000");
    expect(await prepareErr(makeEnv(), baseCreate({ keywords: many(1001) }))).toContain("1000");
    expect(await prepareErr(makeEnv(), baseCreate({ keywords: ["x".repeat(61)] }))).toContain("60 characters");
    await prepareOk(makeEnv(), baseCreate({ keywords: ["x".repeat(60)] }));
  });

  test("regex: count and length", async () => {
    expect(await prepareErr(makeEnv(), baseCreate({ regex: many(11) }))).toContain("10");
    expect(await prepareErr(makeEnv(), baseCreate({ regex: ["x".repeat(261)] }))).toContain("260 characters");
    const env = makeEnv([{ ...keywordRule, regexPatterns: many(10, "r") }]);
    expect(await prepareErr(env, { kind: "automod.edit", rule: "rule1", regexAdd: ["new"] })).toContain("10");
  });

  test("allow list: 100 for keyword, 1000 for keyword_preset, 60 chars", async () => {
    expect(await prepareErr(makeEnv(), baseCreate({ allow: many(101) }))).toContain("100");
    await prepareOk(makeEnv(), baseCreate({ trigger: "keyword_preset", keywords: undefined, presets: ["slurs"], allow: many(1000) }));
    expect(await prepareErr(makeEnv(), baseCreate({ trigger: "keyword_preset", keywords: undefined, presets: ["slurs"], allow: many(1001) }))).toContain("1000");
    expect(await prepareErr(makeEnv(), baseCreate({ allow: ["y".repeat(61)] }))).toContain("60 characters");
  });

  test("exempt roles and channels", async () => {
    const env = makeEnv();
    for (let i = 0; i < 60; i++) {
      (env.guild.roles.cache as Map<string, unknown>).set(`r${i}`, { id: `r${i}` });
      (env.guild.channels.cache as Map<string, unknown>).set(`ch${i}`, { id: `ch${i}`, type: ChannelType.GuildText });
    }
    expect(await prepareErr(env, baseCreate({ exemptRoles: many(21, "r") }))).toContain("20");
    expect(await prepareErr(env, baseCreate({ exemptChannels: many(51, "ch") }))).toContain("50");
    await prepareOk(env, baseCreate({ exemptRoles: many(20, "r"), exemptChannels: many(50, "ch") }));
    env.rules.set("rule1", makeRule({ ...keywordRule, exemptRoles: many(20, "r") }));
    expect(await prepareErr(env, { kind: "automod.edit", rule: "rule1", exemptRolesAdd: ["r-mod"] })).toContain("20");
  });

  test("timeout duration cap", async () => {
    expect(await prepareErr(makeEnv(), baseCreate({ actions: [{ type: "timeout", durationSeconds: AUTOMOD_LIMITS.timeoutSeconds + 1 }] }))).toContain("2419200");
    await prepareOk(makeEnv(), baseCreate({ actions: [{ type: "timeout", durationSeconds: AUTOMOD_LIMITS.timeoutSeconds }] }));
  });

  test("block_message custom message and mention limit", async () => {
    expect(await prepareErr(makeEnv(), baseCreate({ actions: [{ type: "block_message", customMessage: "m".repeat(151) }] }))).toContain("150");
    expect(await prepareErr(makeEnv(), baseCreate({ trigger: "mention_spam", keywords: undefined, mentionLimit: 51 }))).toContain("50");
  });

  test("per-guild rule counts per trigger type", async () => {
    const keywordRules = Array.from({ length: 6 }, (_, i) => ({ ...keywordRule, id: `k${i}` }));
    expect(await prepareErr(makeEnv(keywordRules), baseCreate())).toContain("allows 6");
    await prepareOk(makeEnv(keywordRules.slice(0, 5)), baseCreate());
    const spam = makeEnv([{ id: "s", name: "Spam", enabled: true, triggerType: AutoModerationRuleTriggerType.Spam }]);
    expect(await prepareErr(spam, baseCreate({ trigger: "spam", keywords: undefined }))).toContain("allows 1");
  });

  test("rule count is re-checked at apply", async () => {
    const env = makeEnv(Array.from({ length: 5 }, (_, i) => ({ ...keywordRule, id: `k${i}` })));
    const prepared = await prepareOk(env, baseCreate());
    env.rules.set("k5", makeRule({ ...keywordRule, id: "k5" }));
    await expect(createHandler.apply(applyCtx(env), prepared)).rejects.toBeInstanceOf(DriftError);
    expect(env.creates).toHaveLength(0);
  });

  test("send_alert_message channel must be a text channel", async () => {
    expect(await prepareErr(makeEnv(), baseCreate({ actions: [{ type: "send_alert_message", channel: "c-voice" }] }))).toContain("text channel");
    expect(await prepareErr(makeEnv(), baseCreate({ actions: [{ type: "send_alert_message", channel: "missing" }] }))).toContain("not found");
    const refs = new Map<string, RefInfo>([["cat", { name: "cat", entity: "channel", opIndex: 0, isCategory: true }]]);
    expect(await prepareErr(makeEnv(), baseCreate({ actions: [{ type: "send_alert_message", channel: "$ref:cat" }] }), prepCtx(makeEnv(), { refs }))).toContain("category");
    await prepareOk(makeEnv(), baseCreate({ actions: [{ type: "send_alert_message", channel: "c-text" }] }));
  });

  test("trigger fields that don't apply are rejected", async () => {
    expect(await prepareErr(makeEnv(), baseCreate({ trigger: "spam" }))).toContain("keywords/regex only apply");
    expect(await prepareErr(makeEnv(), baseCreate({ presets: ["slurs"] }))).toContain("presets only apply");
    expect(await prepareErr(makeEnv(), baseCreate({ mentionLimit: 5 }))).toContain("mentionLimit only applies");
    expect(await prepareErr(makeEnv(), baseCreate({ keywords: [] }))).toContain("at least one keyword");
    expect(await prepareErr(makeEnv(), baseCreate({ actions: [] }))).toContain("at least one action");
  });
});

describe("timeout trigger restriction", () => {
  test("timeout allowed on keyword and mention_spam only", async () => {
    const timeout = [{ type: "timeout" as const, durationSeconds: 60 }];
    await prepareOk(makeEnv(), baseCreate({ actions: timeout }));
    await prepareOk(makeEnv(), baseCreate({ trigger: "mention_spam", keywords: undefined, mentionLimit: 5, actions: timeout }));
    expect(await prepareErr(makeEnv(), baseCreate({ trigger: "spam", keywords: undefined, actions: timeout }))).toContain("only allowed on keyword and mention_spam");
    expect(await prepareErr(makeEnv(), baseCreate({ trigger: "member_profile", actions: timeout }))).toContain("only allowed");
    expect(await prepareErr(makeEnv(), baseCreate({ trigger: "keyword_preset", keywords: undefined, presets: ["slurs"], actions: timeout }))).toContain("only allowed");
    const env = makeEnv([{ id: "p", name: "Profiles", enabled: true, triggerType: AutoModerationRuleTriggerType.MemberProfile }]);
    expect(await prepareErr(env, { kind: "automod.edit", rule: "p", actions: timeout })).toContain("only allowed");
  });

  test("timeout needs ModerateMembers from approver and bot", async () => {
    const prepared = await prepareOk(makeEnv(), baseCreate({ actions: [{ type: "timeout", durationSeconds: 60 }] }));
    expect(prepared.required[0].permissions).toEqual(["ManageGuild", "ModerateMembers"]);
    const env = makeEnv();
    expect(await prepareErr(env, baseCreate({ actions: [{ type: "timeout", durationSeconds: 60 }] }), prepCtx(env, { member: me([PermissionFlagsBits.ManageGuild]) }))).toContain("ModerateMembers");
  });
});

describe("automod bot checks", () => {
  test("prepare rejects and apply throws without ManageGuild", async () => {
    const env = makeEnv([keywordRule]);
    expect(await prepareErr(env, baseCreate(), prepCtx(env, { member: me([]) }))).toContain("ManageGuild");
    const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["x"] });
    await expect(editHandler.apply(applyCtx(env, { member: me([]) }), prepared)).rejects.toThrow("ManageGuild");
    expect(env.edits).toHaveLength(0);
  });
});

describe("automod_disabled warning", () => {
  test("disabling an enabled rule warns", async () => {
    const prepared = await prepareOk(makeEnv([keywordRule]), { kind: "automod.edit", rule: "rule1", enabled: false });
    expect(prepared.warnings.map((w) => w.kind)).toEqual(["automod_disabled"]);
    expect(prepared.summary).toBe("**Edit automod rule** Scam links: disable");
  });

  test("disabling an already-disabled rule doesn't", async () => {
    const prepared = await prepareOk(makeEnv([{ ...keywordRule, enabled: false }]), { kind: "automod.edit", rule: "rule1", enabled: false });
    expect(prepared.warnings.map((w) => w.kind)).toEqual(["no_effect"]);
  });
});

describe("automod.create", () => {
  test("summary, payload and reason", async () => {
    const env = makeEnv();
    const refs = new Map<string, RefInfo>([["logs", { name: "logs", entity: "channel", opIndex: 0 }]]);
    const op = baseCreate({
      name: "Scam links",
      keywords: many(12),
      actions: [{ type: "block_message" }, { type: "send_alert_message", channel: "$ref:logs" }],
      exemptChannels: ["c-cat"],
    });
    const prepared = await prepareOk(env, op, prepCtx(env, { refs }));
    expect(prepared.summary).toBe("**Create automod rule** Scam links (blocks messages, alerts $ref:logs with 12 keywords)");
    const ctx = applyCtx(env, { refs: { "$ref:logs": "c-logs" } });
    const out = await createHandler.apply(ctx, prepared);
    expect(out.createdId).toBe("new-rule");
    const c = env.creates[0] as Record<string, unknown>;
    expect(c.reason).toBe(ctx.reason);
    expect(c.enabled).toBe(true);
    expect(c.eventType).toBe(AutoModerationRuleEventType.MessageSend);
    expect(c.triggerType).toBe(AutoModerationRuleTriggerType.Keyword);
    expect(c.exemptChannels).toEqual(["c-cat"]);
    expect(c.actions).toEqual([
      { type: AutoModerationActionType.BlockMessage, metadata: undefined },
      { type: AutoModerationActionType.SendAlertMessage, metadata: { channel: "c-logs" } },
    ]);
  });

  test("member_profile rules use the MemberUpdate event", async () => {
    const env = makeEnv();
    const prepared = await prepareOk(env, baseCreate({ trigger: "member_profile" }));
    await createHandler.apply(applyCtx(env), prepared);
    expect((env.creates[0] as Record<string, unknown>).eventType).toBe(AutoModerationRuleEventType.MemberUpdate);
  });

  test("editing a rule created in the same batch is rejected", async () => {
    expect(await prepareErr(makeEnv(), { kind: "automod.edit", rule: "$ref:new", keywordsAdd: ["x"] })).toContain("same batch");
  });
});

describe("automod edge cases", () => {
  const timeoutRule: RuleData = {
    ...keywordRule,
    actions: [{ type: AutoModerationActionType.Timeout, metadata: { durationSeconds: 60 } }],
  };

  test("editing a rule whose live actions include timeout still needs ModerateMembers", async () => {
    const env = makeEnv([timeoutRule]);
    const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["x"] });
    expect(prepared.required[0].permissions).toEqual(["ManageGuild", "ModerateMembers"]);
    const noMod = me([PermissionFlagsBits.ManageGuild]);
    expect(await prepareErr(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["x"] }, prepCtx(env, { member: noMod }))).toContain("ModerateMembers");
    await expect(editHandler.apply(applyCtx(env, { member: noMod }), prepared)).rejects.toThrow("ModerateMembers");
    expect(env.edits).toHaveLength(0);
    const replaced = await prepareOk(env, { kind: "automod.edit", rule: "rule1", actions: [{ type: "block_message" }] }, prepCtx(env, { member: noMod }));
    expect(replaced.required[0].permissions).toEqual(["ManageGuild"]);
  });

  test("mention_spam create requires mentionLimit and writes mentionTotalLimit", async () => {
    expect(await prepareErr(makeEnv(), baseCreate({ trigger: "mention_spam", keywords: undefined }))).toContain("needs mentionLimit");
    expect(await prepareErr(makeEnv(), baseCreate({ trigger: "mention_spam", keywords: undefined, mentionLimit: 0 }))).toContain("1–50");
    const env = makeEnv();
    const prepared = await prepareOk(env, baseCreate({ name: "Pings", trigger: "mention_spam", keywords: undefined, mentionLimit: 5 }));
    expect(prepared.summary).toBe("**Create automod rule** Pings (blocks messages over 5 mentions)");
    expect(prepared.summary).not.toContain("raid");
    await createHandler.apply(applyCtx(env), prepared);
    const c = env.creates[0] as Record<string, unknown>;
    expect(c.triggerType).toBe(AutoModerationRuleTriggerType.MentionSpam);
    expect(c.triggerMetadata).toEqual({ mentionTotalLimit: 5 });
  });

  test("keyword_preset create maps presets", async () => {
    const env = makeEnv();
    const prepared = await prepareOk(env, baseCreate({ trigger: "keyword_preset", keywords: undefined, presets: ["profanity", "sexual_content", "slurs"], allow: ["ok"] }));
    await createHandler.apply(applyCtx(env), prepared);
    expect((env.creates[0] as Record<string, unknown>).triggerMetadata).toEqual({
      allowList: ["ok"],
      presets: [AutoModerationRuleKeywordPresetType.Profanity, AutoModerationRuleKeywordPresetType.SexualContent, AutoModerationRuleKeywordPresetType.Slurs],
    });
  });

  test("repeated presets are rejected", async () => {
    expect(await prepareErr(makeEnv(), baseCreate({ trigger: "keyword_preset", keywords: undefined, presets: ["slurs", "slurs"] }))).toContain("must not repeat");
  });

  test("regex add/remove is case-sensitive", async () => {
    const env = makeEnv([{ ...keywordRule, regexPatterns: ["Foo.*"] }]);
    const prepared = await prepareOk(env, { kind: "automod.edit", rule: "rule1", regexAdd: ["foo.*"], regexRemove: ["FOO.*"] });
    expect(prepared.detail.some((d) => d.kind === "text" && d.text.includes("1 already absent"))).toBe(true);
    await editHandler.apply(applyCtx(env), prepared);
    const meta = env.edits[0].opts.triggerMetadata as { regexPatterns: string[] };
    expect(meta.regexPatterns).toEqual(["Foo.*", "foo.*"]);
  });

  test("only an unknown-rule error is reported as not found", async () => {
    expect(await prepareErr(makeEnv(), { kind: "automod.edit", rule: "missing", keywordsAdd: ["x"] })).toBe("automod rule missing not found");
    const env = makeEnv([keywordRule]);
    env.fetchError = Object.assign(new Error("Missing Access"), { code: 50001, status: 403 });
    const err = await prepareErr(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["x"] });
    expect(err).toContain("couldn't fetch automod rule rule1");
    expect(err).toContain("Missing Access");
    env.fetchError = Object.assign(new Error("Unknown Guild"), { code: 10004, status: 404 });
    expect(await prepareErr(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["x"] })).toContain("couldn't fetch automod rule rule1");
  });

  test("unchanged action list is no_effect and isn't shown as a change", async () => {
    const env = makeEnv([{ ...keywordRule, actions: [{ type: AutoModerationActionType.SendAlertMessage, metadata: { channelId: "c-text" } }, { type: AutoModerationActionType.BlockMessage }] }]);
    const op: AutomodEditOp = { kind: "automod.edit", rule: "rule1", actions: [{ type: "block_message" }, { type: "send_alert_message", channel: "c-text" }] };
    const prepared = await prepareOk(env, op, { ...prepCtx(env), label: (ref) => `#${ref}` });
    expect(prepared.warnings.map((w) => w.kind)).toEqual(["no_effect"]);
    expect(prepared.summary).toBe("**Edit automod rule** Scam links: no changes");
    const out = await editHandler.apply(applyCtx(env), prepared);
    expect(env.edits).toHaveLength(0);
    expect(out.note).toContain("no changes needed");
    const changed = await prepareOk(env, { ...op, actions: [{ type: "block_message", customMessage: "nope" }, { type: "send_alert_message", channel: "c-text" }] });
    expect(changed.warnings).toEqual([]);
  });

  test("line breaks are rejected in entries, names and custom messages", async () => {
    expect(await prepareErr(makeEnv(), baseCreate({ keywords: ["a\n+ b"] }))).toContain("line breaks");
    expect(await prepareErr(makeEnv(), baseCreate({ regex: ["a\rb"] }))).toContain("line breaks");
    expect(await prepareErr(makeEnv(), baseCreate({ allow: ["a\nb"] }))).toContain("line breaks");
    expect(await prepareErr(makeEnv(), baseCreate({ name: "x\ny" }))).toContain("line breaks");
    expect(await prepareErr(makeEnv(), baseCreate({ actions: [{ type: "block_message", customMessage: "a\nb" }] }))).toContain("line breaks");
    const env = makeEnv([keywordRule]);
    expect(await prepareErr(env, { kind: "automod.edit", rule: "rule1", keywordsAdd: ["a\nb"] })).toContain("line breaks");
    expect(await prepareErr(env, { kind: "automod.edit", rule: "rule1", allowRemove: ["a\rb"] })).toContain("line breaks");
    expect(await prepareErr(env, { kind: "automod.edit", rule: "rule1", name: "a\nb" })).toContain("line breaks");
  });
});
