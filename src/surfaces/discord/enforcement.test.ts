import { describe, expect, test } from "bun:test";
import type { Client } from "discord.js";
import type { ToolContext } from "../../core/contracts.ts";
import { deleteUserMessagesEntry } from "../../core/tools/discord/deleteUserMessages.ts";
import { timeoutMemberEntry } from "../../core/tools/discord/tools.ts";
import type { GuildConfig } from "../../guildConfig.ts";
import type { AutoModScope } from "../../modules/moderation/enforcementGuard.ts";
import { DiscordHost } from "./hosts/discordHost.ts";

const GUILD = "100000000000000001";
const INCIDENT = "200000000000000001";
const OTHER_CHANNEL = "200000000000000002";
const REPORTER = "300000000000000001";
const TARGET = "300000000000000002";
const DAY = 24 * 60 * 60 * 1000;
const SCOPE: AutoModScope = { reporterUserId: REPORTER, incidentChannelId: INCIDENT };

interface Options {
  roles?: string[];
  joinedDaysAgo?: number | null;
  left?: boolean;
  scope?: AutoModScope | null;
  config?: Partial<GuildConfig>;
}

function setup(opts: Options = {}) {
  const calls = { timeouts: 0, deletes: 0, candidateLookups: 0, memberFetches: [] as unknown[] };
  const joined = opts.joinedDaysAgo === undefined ? 1 : opts.joinedDaysAgo;
  const member = {
    roles: { cache: new Map((opts.roles ?? []).map((id) => [id, {}])) },
    joinedTimestamp: joined === null ? null : Date.now() - joined * DAY,
    timeout: async () => { calls.timeouts++; },
  };
  const guild = {
    members: {
      fetch: async (arg: unknown) => {
        calls.memberFetches.push(arg);
        if (opts.left) throw new Error("Unknown Member");
        return member;
      },
    },
  };
  const client = {
    guilds: { cache: new Map([[GUILD, guild]]) },
    channels: {
      fetch: async () => ({
        guildId: GUILD,
        isTextBased: () => true,
        isDMBased: () => false,
        bulkDelete: async (ids: string[]) => { calls.deletes++; return new Map(ids.map((id) => [id, {}])); },
        messages: { fetch: async () => ({ delete: async () => { calls.deletes++; } }) },
      }),
    },
  } as unknown as Client<true>;
  const host = new DiscordHost(
    client,
    GUILD,
    { allowedRoles: ["mods"], modImmuneRoleIds: ["vip"], ...opts.config },
    opts.scope === null ? undefined : (opts.scope ?? SCOPE),
  );
  const ctx = {
    discord: host,
    messageCache: {
      findDeletableMessages: async () => {
        calls.candidateLookups++;
        return [{ discord_id: "400000000000000001", content: "bad", created_at: Date.now() }];
      },
    },
  } as unknown as ToolContext & never;
  const timeout = async (input: Record<string, unknown> = {}) =>
    (await timeoutMemberEntry.execute({ user_id: TARGET, duration_ms: 3_600_000, severity: "standard", ...input }, ctx)).content;
  const del = async (input: Record<string, unknown> = {}) =>
    (await deleteUserMessagesEntry.execute({ user_id: TARGET, channel_id: INCIDENT, severity: "standard", ...input }, ctx)).content;
  return { host, calls, timeout, del };
}

async function expectBothRefused(opts: Options, input: Record<string, unknown>, reason: string) {
  for (const autoModDryRun of [false, true]) {
    const s = setup({ ...opts, config: { ...opts.config, autoModDryRun } });
    expect(await s.timeout(input)).toContain(reason);
    expect(await s.del(input)).toContain(reason);
    expect(s.calls).toMatchObject({ timeouts: 0, deletes: 0, candidateLookups: 0 });
  }
}

describe("auto-mod enforcement refusals", () => {
  test("the reporter, whatever the severity", async () => {
    await expectBothRefused({}, { user_id: REPORTER, severity: "severe" }, "reporter who triggered");
  });

  test("an ID that isn't a bare snowflake, so the reporter can't slip past the comparison", async () => {
    await expectBothRefused({}, { user_id: `<@${REPORTER}>` }, "not a valid user ID");
    await expectBothRefused({}, { user_id: ` ${REPORTER}` }, "not a valid user ID");
  });

  test("members with an immune or allowed role, whatever the severity", async () => {
    await expectBothRefused({ roles: ["vip"] }, { severity: "severe" }, "mod-immune role");
    await expectBothRefused({ roles: ["mods"] }, { severity: "severe" }, "mod-immune role");
  });

  test("members whose roles can't be checked", async () => {
    await expectBothRefused({ left: true }, { severity: "severe" }, "immunity can't be checked");
  });

  test("standard violations past the configured threshold", async () => {
    await expectBothRefused({ joinedDaysAgo: 4 }, {}, "more than 3 day(s) ago");
    await expectBothRefused({ joinedDaysAgo: 2, config: { newMemberThresholdDays: 1 } }, {}, "more than 1 day(s) ago");
  });

  test("a missing or unknown severity counts as standard", async () => {
    await expectBothRefused({ joinedDaysAgo: 4 }, { severity: undefined }, "standard violation");
    await expectBothRefused({ joinedDaysAgo: 4 }, { severity: "SEVERE!" }, "standard violation");
  });

  test("standard violations with an unknown join date", async () => {
    await expectBothRefused({ joinedDaysAgo: null }, {}, "join date is unknown");
  });

  test("runs without an auto-mod scope", async () => {
    await expectBothRefused({ scope: null }, { severity: "severe" }, "only available during an auto-mod run");
  });

  test("deletion outside the incident channel, before any lookup", async () => {
    for (const channel_id of [OTHER_CHANNEL, undefined]) {
      const s = setup();
      expect(await s.del({ channel_id, severity: "severe" })).toContain("only the incident channel");
      expect(s.calls).toEqual({ timeouts: 0, deletes: 0, candidateLookups: 0, memberFetches: [] });
    }
  });

  test("the host itself rejects the reporter and other channels", async () => {
    const s = setup();
    expect(await s.host.timeoutMember({ userId: REPORTER, durationMs: 1000, modImmuneRoleIds: [] })).toHaveProperty("error");
    expect(
      await s.host.deleteMemberMessages({ channelId: OTHER_CHANNEL, candidates: [{ id: "400000000000000001", content: "", createdAt: 0 }] }),
    ).toHaveProperty("error");
    expect(s.calls).toMatchObject({ timeouts: 0, deletes: 0 });
  });
});

describe("auto-mod enforcement still acts", () => {
  test("on a new member's standard violation", async () => {
    const s = setup({ joinedDaysAgo: 1 });
    expect(await s.timeout()).toContain("Timeout applied");
    expect(await s.del()).toContain("Deleted 1 message(s)");
    expect(s.calls).toMatchObject({ timeouts: 1, deletes: 1 });
  });

  test("on an established member's severe violation", async () => {
    const s = setup({ joinedDaysAgo: 900 });
    expect(await s.timeout({ severity: "severe" })).toContain("Timeout applied");
    expect(await s.del({ severity: "severe" })).toContain("Deleted 1 message(s)");
    expect(s.calls).toMatchObject({ timeouts: 1, deletes: 1 });
  });

  test("with fresh member data rather than the cache", async () => {
    const s = setup();
    await s.timeout();
    expect(s.calls.memberFetches[0]).toEqual({ user: TARGET, force: true });
  });

  test("without touching Discord in dry-run", async () => {
    const s = setup({ config: { autoModDryRun: true } });
    expect(await s.timeout()).toContain("[DRY RUN]");
    expect(await s.del()).toContain("[DRY RUN]");
    expect(s.calls).toMatchObject({ timeouts: 0, deletes: 0 });
  });
});
