import { describe, expect, test } from "bun:test";
import {
  ChannelType,
  GuildExplicitContentFilter,
  GuildSystemChannelFlags,
  GuildVerificationLevel,
  PermissionFlagsBits,
  PermissionsBitField,
  SystemChannelFlagsBitField,
  type Guild,
  type GuildMember,
} from "discord.js";
import type { ServerEditOp } from "../../../../core/tools/serverActions/ops.ts";
import { DriftError, type ApplyContext, type PrepareContext, type PreparedOp, type RefInfo } from "../types.ts";
import { serverHandlers } from "./server.ts";

interface GuildState {
  features: string[];
  verificationLevel: GuildVerificationLevel;
  explicitContentFilter: GuildExplicitContentFilter;
  defaultMessageNotifications: number;
  systemChannelId: string | null;
  systemChannelFlags: Readonly<SystemChannelFlagsBitField>;
  rulesChannelId: string | null;
  publicUpdatesChannelId: string | null;
  safetyAlertsChannelId: string | null;
  afkChannelId: string | null;
  afkTimeout: number;
}

interface Env {
  guild: Guild;
  state: GuildState;
  edits: Record<string, unknown>[];
}

function makeEnv(over: Partial<GuildState> = {}): Env {
  const state: GuildState = {
    features: [],
    verificationLevel: GuildVerificationLevel.Low,
    explicitContentFilter: GuildExplicitContentFilter.Disabled,
    defaultMessageNotifications: 0,
    systemChannelId: null,
    systemChannelFlags: new SystemChannelFlagsBitField(0),
    rulesChannelId: null,
    publicUpdatesChannelId: null,
    safetyAlertsChannelId: null,
    afkChannelId: null,
    afkTimeout: 300,
    ...over,
  };
  const env: Env = { guild: undefined as unknown as Guild, state, edits: [] };
  const channels = new Map([
    ["c-text", { id: "c-text", type: ChannelType.GuildText }],
    ["c-text2", { id: "c-text2", type: ChannelType.GuildText }],
    ["c-voice", { id: "c-voice", type: ChannelType.GuildVoice }],
    ["c-cat", { id: "c-cat", type: ChannelType.GuildCategory }],
  ]);
  const guild = {
    id: "g1",
    channels: { cache: channels },
    async fetch() {
      return guild;
    },
    async edit(opts: Record<string, unknown>) {
      env.edits.push(opts);
      return guild;
    },
  };
  for (const key of Object.keys(state) as (keyof GuildState)[]) {
    Object.defineProperty(guild, key, { get: () => env.state[key], enumerable: true });
  }
  env.guild = guild as unknown as Guild;
  return env;
}

function me(perms: bigint[] = [PermissionFlagsBits.ManageGuild]): GuildMember {
  return { permissions: new PermissionsBitField(perms) } as unknown as GuildMember;
}

function prepCtx(env: Env, opts: { member?: GuildMember; refs?: Map<string, RefInfo> } = {}): PrepareContext {
  return { guild: env.guild, me: opts.member ?? me(), refs: opts.refs ?? new Map(), label: (ref) => `<#${ref}>` };
}

function applyCtx(env: Env, opts: { member?: GuildMember; refs?: Record<string, string> } = {}): ApplyContext {
  return { guild: env.guild, me: opts.member ?? me(), resolve: (ref) => opts.refs?.[ref] ?? ref, reason: "sushii-agent #abc" };
}

const [handler] = serverHandlers;

function op(fields: Omit<ServerEditOp, "kind">): ServerEditOp {
  return { kind: "server.edit", ...fields };
}

async function prepareOk(env: Env, o: ServerEditOp, ctx = prepCtx(env)): Promise<PreparedOp> {
  const r = await handler.prepare(ctx, o, 0);
  if ("error" in r) throw new Error(`unexpected error: ${r.error}`);
  return { ...r, dependsOn: [] };
}

async function prepareErr(env: Env, o: ServerEditOp, ctx = prepCtx(env)): Promise<string> {
  const r = await handler.prepare(ctx, o, 0);
  if (!("error" in r)) throw new Error("expected an error");
  return r.error;
}

describe("server.edit prepare", () => {
  test("summary and detail", async () => {
    const prepared = await prepareOk(makeEnv(), op({ verificationLevel: "medium", explicitContentFilter: "all_members" }));
    expect(prepared.summary).toBe("**Verification** Low → Medium · **Content filter** off → all members");
    const text = prepared.detail[0].kind === "text" ? prepared.detail[0].text : "";
    expect(text).toContain("Verification: Low → Medium (Medium: account older than 5 minutes)");
    expect(text).toContain("Content filter: off → all members");
    expect(prepared.required).toEqual([{ scope: { kind: "guild" }, permissions: ["ManageGuild"] }]);
    expect(prepared.snapshot).toEqual({ verificationLevel: GuildVerificationLevel.Low, explicitContentFilter: GuildExplicitContentFilter.Disabled });
  });

  test("afk timeout must be one of Discord's values", async () => {
    for (const s of [60, 300, 900, 1800, 3600] as const) await prepareOk(makeEnv(), op({ afkTimeoutSeconds: s }));
    expect(await prepareErr(makeEnv(), op({ afkTimeoutSeconds: 120 as 60 }))).toContain("60, 300, 900, 1800, 3600");
  });

  test("channel types", async () => {
    expect(await prepareErr(makeEnv(), op({ afkChannel: "c-text" }))).toContain("voice channel");
    await prepareOk(makeEnv(), op({ afkChannel: "c-voice" }));
    expect(await prepareErr(makeEnv(), op({ systemChannel: "c-voice" }))).toContain("text channel");
    expect(await prepareErr(makeEnv(), op({ systemChannel: "c-cat" }))).toContain("text channel");
    expect(await prepareErr(makeEnv(), op({ systemChannel: "nope" }))).toContain("not found");
    await prepareOk(makeEnv(), op({ systemChannel: null }));
    const community = makeEnv({ features: ["COMMUNITY"], explicitContentFilter: GuildExplicitContentFilter.AllMembers });
    expect(await prepareErr(community, op({ rulesChannel: "c-voice" }))).toContain("text channel");
  });

  test("community channels need the COMMUNITY feature", async () => {
    for (const field of ["rulesChannel", "publicUpdatesChannel", "safetyAlertsChannel"] as const) {
      expect(await prepareErr(makeEnv(), op({ [field]: "c-text" }))).toContain("requires a Community server");
      await prepareOk(makeEnv({ features: ["COMMUNITY"] }), op({ [field]: "c-text" }));
    }
  });

  test("community guilds keep content filter on all members and verification ≥ low", async () => {
    const env = makeEnv({ features: ["COMMUNITY"] });
    expect(await prepareErr(env, op({ explicitContentFilter: "members_without_roles" }))).toContain("all members");
    expect(await prepareErr(env, op({ explicitContentFilter: "disabled" }))).toContain("all members");
    expect(await prepareErr(env, op({ verificationLevel: "none" }))).toContain("at least low");
    await prepareOk(env, op({ verificationLevel: "low", explicitContentFilter: "all_members" }));
    await prepareOk(makeEnv(), op({ verificationLevel: "none", explicitContentFilter: "disabled" }));
  });

  test("community guilds can't clear the rules or community updates channel", async () => {
    const env = makeEnv({ features: ["COMMUNITY"], rulesChannelId: "c-text", publicUpdatesChannelId: "c-text2" });
    expect(await prepareErr(env, op({ rulesChannel: null }))).toContain("must keep a rules channel");
    expect(await prepareErr(env, op({ publicUpdatesChannel: null }))).toContain("must keep a community updates channel");
    await prepareOk(env, op({ safetyAlertsChannel: null }));
    await prepareOk(makeEnv(), op({ rulesChannel: null }));
  });

  test("$ref channels must be non-category channel refs", async () => {
    const refs = new Map<string, RefInfo>([
      ["cat", { name: "cat", entity: "channel", opIndex: 0, isCategory: true }],
      ["role", { name: "role", entity: "role", opIndex: 1 }],
      ["logs", { name: "logs", entity: "channel", opIndex: 2 }],
    ]);
    const env = makeEnv();
    expect(await prepareErr(env, op({ systemChannel: "$ref:cat" }), prepCtx(env, { refs }))).toContain("category");
    expect(await prepareErr(env, op({ systemChannel: "$ref:role" }), prepCtx(env, { refs }))).toContain("not a channel");
    await prepareOk(env, op({ systemChannel: "$ref:logs" }), prepCtx(env, { refs }));
  });

  test("bot needs ManageGuild", async () => {
    const env = makeEnv();
    expect(await prepareErr(env, op({ verificationLevel: "high" }), prepCtx(env, { member: me([]) }))).toContain("ManageGuild");
  });

  test("no-op edit warns", async () => {
    const prepared = await prepareOk(makeEnv(), op({ verificationLevel: "low", afkTimeoutSeconds: 300 }));
    expect(prepared.warnings.map((w) => w.kind)).toEqual(["no_effect"]);
  });
});

describe("server.edit apply", () => {
  test("writes mapped values with reason, resolves refs, keeps unmanaged flag bits", async () => {
    const roleSubBits = GuildSystemChannelFlags.SuppressRoleSubscriptionPurchaseNotifications;
    const env = makeEnv({ systemChannelFlags: new SystemChannelFlagsBitField(roleSubBits | GuildSystemChannelFlags.SuppressJoinNotifications) });
    const refs = new Map<string, RefInfo>([["logs", { name: "logs", entity: "channel", opIndex: 0 }]]);
    const prepared = await prepareOk(
      env,
      op({ verificationLevel: "high", systemChannel: "$ref:logs", systemChannelSuppress: ["boost", "setup_tips"], afkChannel: null, afkTimeoutSeconds: 900 }),
      prepCtx(env, { refs }),
    );
    expect(prepared.summary).toContain("**System messages suppressed** join → boost, setup tips");
    await handler.apply(applyCtx(env, { refs: { "$ref:logs": "c-new" } }), prepared);
    expect(env.edits).toEqual([
      {
        reason: "sushii-agent #abc",
        verificationLevel: GuildVerificationLevel.High,
        systemChannel: "c-new",
        afkChannel: null,
        afkTimeout: 900,
        systemChannelFlags: roleSubBits | GuildSystemChannelFlags.SuppressPremiumSubscriptions | GuildSystemChannelFlags.SuppressGuildReminderNotifications,
      },
    ]);
  });

  test("drift on any touched field aborts without writing", async () => {
    const cases: [Omit<ServerEditOp, "kind">, Partial<GuildState>][] = [
      [{ verificationLevel: "high" }, { verificationLevel: GuildVerificationLevel.Medium }],
      [{ explicitContentFilter: "all_members" }, { explicitContentFilter: GuildExplicitContentFilter.MembersWithoutRoles }],
      [{ defaultNotifications: "only_mentions" }, { defaultMessageNotifications: 1 }],
      [{ systemChannel: "c-text" }, { systemChannelId: "c-text2" }],
      [{ systemChannelSuppress: ["join"] }, { systemChannelFlags: new SystemChannelFlagsBitField(GuildSystemChannelFlags.SuppressPremiumSubscriptions) }],
      [{ afkChannel: "c-voice" }, { afkChannelId: "c-voice" }],
      [{ afkTimeoutSeconds: 60 }, { afkTimeout: 1800 }],
    ];
    for (const [fields, change] of cases) {
      const env = makeEnv();
      const prepared = await prepareOk(env, op(fields));
      Object.assign(env.state, change);
      await expect(handler.apply(applyCtx(env), prepared)).rejects.toBeInstanceOf(DriftError);
      expect(env.edits).toHaveLength(0);
    }
  });

  test("untouched fields and unmanaged flag bits changing is not drift", async () => {
    const env = makeEnv();
    const prepared = await prepareOk(env, op({ systemChannelSuppress: ["join"] }));
    env.state.verificationLevel = GuildVerificationLevel.VeryHigh;
    env.state.systemChannelFlags = new SystemChannelFlagsBitField(GuildSystemChannelFlags.SuppressRoleSubscriptionPurchaseNotifications);
    await handler.apply(applyCtx(env), prepared);
    expect(env.edits[0].systemChannelFlags).toBe(GuildSystemChannelFlags.SuppressRoleSubscriptionPurchaseNotifications | GuildSystemChannelFlags.SuppressJoinNotifications);
  });

  test("losing COMMUNITY before apply aborts", async () => {
    const env = makeEnv({ features: ["COMMUNITY"] });
    const prepared = await prepareOk(env, op({ rulesChannel: "c-text" }));
    env.state.features = [];
    await expect(handler.apply(applyCtx(env), prepared)).rejects.toBeInstanceOf(DriftError);
    expect(env.edits).toHaveLength(0);
  });

  test("bot permission re-check at apply", async () => {
    const env = makeEnv();
    const prepared = await prepareOk(env, op({ verificationLevel: "high" }));
    await expect(handler.apply(applyCtx(env, { member: me([]) }), prepared)).rejects.toThrow("ManageGuild");
    expect(env.edits).toHaveLength(0);
  });
});
