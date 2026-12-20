import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SurfaceCapabilities, SurfaceSession, ToolEntry, ToolHosts } from "../contracts.ts";
import { config } from "../../config.ts";
import type { PrincipalConfig } from "../../orchestration/principals.ts";
import type { TeamConfig } from "../../orchestration/teams.ts";
import { isAuthorized, spaceKey } from "../../orchestration/authz.ts";
import { ALL_TOOL_ENTRIES, createToolRegistry, type ToolAvailability } from "./registry.ts";
import "./hosts.ts";

const AVAILABLE: ToolAvailability = { exa: true, grafanaBaseUrl: true, linear: true, localDispatch: true };

const ALL_CAPS: SurfaceCapabilities = {
  richComponents: true,
  customEmoji: true,
  nativeTimestamps: true,
  threads: true,
  reactions: true,
  progress: true,
  interactiveChoices: true,
  typing: true,
  replyTo: true,
};

function fakeSession(hosts: ToolHosts, capabilities: SurfaceCapabilities = ALL_CAPS): SurfaceSession {
  return {
    capabilities,
    renderer: {
      renderText: (text) => text,
      promptGuidance: () => ({ sections: {} }),
      describeUser: () => "user",
    },
    selfId: "bot",
    selfName: "bot",
    deliver: async () => ({}),
    hosts,
  };
}

// authorized: true so the exa/grafana/linear/host gates below can be tested independently of the
// ops-triage authorization gate, which has its own dedicated tests further down.
const SPACE = { surface: "discord" as const, spaceId: "guild1", authorized: true, isOwner: true };

function registry(availability: ToolAvailability = AVAILABLE) {
  return createToolRegistry(undefined, () => availability);
}

describe("CoreToolRegistry", () => {
  test("no hosts present -> only host-free tools resolve", () => {
    const names = registry().resolve(fakeSession({}), SPACE).map((e) => e.name);

    expect(names).toContain("memory");
    expect(names).toContain("web_search");
    expect(names).toContain("search_logs");
    expect(names).not.toContain("get_guild_info");
    expect(names).not.toContain("search_messages");
    expect(names).not.toContain("get_user_mod_history");
  });

  test("discord host present -> discord-gated tools included, messageCache/mcp-only ones excluded", () => {
    const names = registry().resolve(fakeSession({ discord: {} as never }), { ...SPACE, autoMod: true }).map((e) => e.name);

    expect(names).toContain("get_guild_info");
    expect(names).toContain("timeout_member");
    expect(names).not.toContain("search_messages");
    expect(names).not.toContain("get_user_mod_history");
    // delete_user_messages needs both discord AND messageCache
    expect(names).not.toContain("delete_user_messages");
  });

  test("discord + messageCache hosts present -> delete_user_messages included", () => {
    const names = registry()
      .resolve(fakeSession({ discord: {} as never, messageCache: {} as never }), { ...SPACE, autoMod: true })
      .map((e) => e.name);

    expect(names).toContain("delete_user_messages");
    expect(names).toContain("search_messages");
  });

  test("autoMod tools hidden from a conversational (non-auto-mod) turn even with the discord host present", () => {
    const names = registry()
      .resolve(fakeSession({ discord: {} as never, messageCache: {} as never }), SPACE)
      .map((e) => e.name);

    expect(names).not.toContain("timeout_member");
    expect(names).not.toContain("delete_user_messages");
    expect(names).not.toContain("send_alert_message");
    // non-auto-mod-only discord tools stay available
    expect(names).toContain("get_guild_info");
  });

  test("read_pdf needs neither Exa nor Discord and stays outside autonomous moderation", () => {
    const tools = registry({ ...AVAILABLE, exa: false });
    expect(tools.resolve(fakeSession({}), SPACE).map(e => e.name)).toContain("read_pdf");
    expect(tools.resolve(fakeSession({}), { ...SPACE, autoMod: true }).map(e => e.name)).not.toContain("read_pdf");
  });

  test("sandbox_agent appears only with a sandbox host and stays outside autonomous moderation", () => {
    const names = (hosts: ToolHosts, autoMod = false) => registry().resolve(fakeSession(hosts), { ...SPACE, autoMod }).map((e) => e.name);
    const hosts: ToolHosts = { sandbox: {} as never };
    expect(names({})).not.toContain("sandbox_agent");
    expect(names({ discord: {} as never })).not.toContain("sandbox_agent");
    expect(names(hosts)).toContain("sandbox_agent");
    expect(names(hosts, true)).not.toContain("sandbox_agent");
  });

  test("web_search/fetch_url_content hidden when no Exa key is configured", () => {
    const names = registry({ ...AVAILABLE, exa: false }).resolve(fakeSession({}), SPACE).map((e) => e.name);

    expect(names).not.toContain("web_search");
    expect(names).not.toContain("fetch_url_content");
  });

  test("ops-triage Grafana/Linear tools hidden from an unauthorized caller, even with credentials set", () => {
    const names = registry().resolve(fakeSession({}), { ...SPACE, authorized: false, isOwner: false }).map((e) => e.name);

    expect(names).not.toContain("search_logs");
    expect(names).not.toContain("get_trace");
    expect(names).not.toContain("file_linear_issue");
  });

  test("Grafana tools hidden without a Grafana base URL, Linear tools unaffected", () => {
    const names = registry({ ...AVAILABLE, grafanaBaseUrl: false }).resolve(fakeSession({}), SPACE).map((e) => e.name);

    expect(names).not.toContain("search_logs");
    expect(names).toContain("file_linear_issue");
  });

  test("Linear tools hidden without both a Linear API key and team id", () => {
    const names = registry({ ...AVAILABLE, linear: false }).resolve(fakeSession({}), SPACE).map((e) => e.name);

    expect(names).not.toContain("file_linear_issue");
    expect(names).toContain("search_logs");
  });

  test("mcp host present -> mcp-gated tools included", () => {
    const names = registry().resolve(fakeSession({ mcp: {} as never }), SPACE).map((e) => e.name);

    expect(names).toContain("get_user_mod_history");
    expect(names).toContain("get_user_cross_server_bans");
    expect(names).toContain("get_guild_recent_cases");
  });

  test("interactiveChoices false -> ask_question excluded even with no host requirement", () => {
    const caps = { ...ALL_CAPS, interactiveChoices: false };
    const names = registry().resolve(fakeSession({}, caps), SPACE).map((e) => e.name);

    expect(names).not.toContain("ask_question");
    // other host-free tools still resolve
    expect(names).toContain("memory");
  });

  test("interactiveChoices true -> ask_question included", () => {
    const names = registry().resolve(fakeSession({}), SPACE).map((e) => e.name);
    expect(names).toContain("ask_question");
  });

  test("default availability (no override) reads the live config singleton without throwing", () => {
    const names = createToolRegistry().resolve(fakeSession({}), SPACE).map((e) => e.name);
    expect(names).toContain("memory");
  });

  test("every declared tool name is unique", () => {
    const names = ALL_TOOL_ENTRIES.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test("moderation-module tools hidden from a conversational discord turn when moderationOn is false", () => {
    const names = registry()
      .resolve(fakeSession({ discord: {} as never }), { ...SPACE, moderationOn: false })
      .map((e) => e.name);
    expect(names).not.toContain("list_automod_rules");
    expect(names).not.toContain("search_audit_log");
    // non-moderation discord tools stay available — the entry gate/chat access is independent.
    expect(names).toContain("get_guild_info");
  });

  test("moderation-module tools visible on a conversational discord turn when moderationOn is true", () => {
    const names = registry()
      .resolve(fakeSession({ discord: {} as never }), { ...SPACE, moderationOn: true })
      .map((e) => e.name);
    expect(names).toContain("list_automod_rules");
    expect(names).toContain("search_audit_log");
  });

  test("auto-mod cannot change persistent configuration, ask questions, or use owner tools", () => {
    const names = registry().resolve(fakeSession({ discord: {} as never }), { ...SPACE, autoMod: true }).map((e) => e.name);
    for (const tool of ["memory", "update_server_context", "ask_question", "add_automod_keyword", "delete_automod_keyword", "search_logs"]) {
      expect(names).not.toContain(tool);
    }
    expect(names).toContain("list_automod_rules");
  });

  test("the autonomous auto-mod driver keeps moderation-module tools even if moderationOn is left unset", () => {
    const names = registry()
      .resolve(fakeSession({ discord: {} as never }), { ...SPACE, autoMod: true })
      .map((e) => e.name);
    expect(names).toContain("list_automod_rules");
    expect(names).toContain("search_audit_log");
  });
});

describe("owner/ops gating (author-aware authorized; update_profile stays owner-DM)", () => {
  const prev = config.principals;
  const DRK: Record<string, PrincipalConfig> = { drk: { owner: true, identities: { slack: "U0OWNERTEST0" } } };
  beforeEach(() => {
    config.principals = DRK;
  });
  afterEach(() => {
    config.principals = prev;
  });

  test("owner (authorized) in a private space (ANY surface) sees team_config + update_profile", () => {
    const names = registry()
      .resolve(fakeSession({}), { surface: "slack", spaceId: "T1", isOwner: true, isPrivate: true, authorized: true })
      .map((e) => e.name);
    expect(names).toContain("team_config");
    expect(names).toContain("update_profile");
  });

  test("owner in a NON-private space gets team_config but not update_profile; a non-authorized caller gets neither", () => {
    const publicOwner = registry()
      .resolve(fakeSession({}), { surface: "slack", spaceId: "C1", isOwner: true, isPrivate: false, authorized: true })
      .map((e) => e.name);
    // team_config gates on `authorized`, not DM, so an authorized caller has it in a channel too.
    expect(publicOwner).toContain("team_config");
    // update_profile stays owner-DM-first (editing the personal profile shouldn't happen in a shared space).
    expect(publicOwner).not.toContain("update_profile");

    const privateNonAuth = registry()
      .resolve(fakeSession({}), { surface: "slack", spaceId: "T1", isOwner: false, isPrivate: true, authorized: false })
      .map((e) => e.name);
    expect(privateNonAuth).not.toContain("team_config");
    expect(privateNonAuth).not.toContain("update_profile");
  });

  test("a trusted member sees team_config but cannot invoke owner tools", () => {
    const names = registry()
      .resolve(fakeSession({}), { surface: "slack", spaceId: "C1", isOwner: false, isPrivate: true, authorized: true })
      .map((e) => e.name);
    expect(names).toContain("team_config");
    expect(names).not.toContain("search_logs");
    expect(names).not.toContain("file_linear_issue");
    expect(names).not.toContain("update_profile");
  });

  test("the discord:dm space string alone no longer suffices — the authorized/isOwner/isPrivate flags decide", () => {
    const noFlags = registry().resolve(fakeSession({}), { surface: "discord", spaceId: "dm" }).map((e) => e.name);
    expect(noFlags).not.toContain("team_config");
    expect(noFlags).not.toContain("update_profile");
  });

  test("team_config is visible only to an authorized, non-auto-mod caller", () => {
    const names = (space: { authorized?: boolean; autoMod?: boolean }) =>
      registry().resolve(fakeSession({}), { surface: "slack", spaceId: "T1", ...space }).map((e) => e.name);
    expect(names({ authorized: true })).toContain("team_config");
    expect(names({ authorized: false })).not.toContain("team_config");
    expect(names({ authorized: true, autoMod: true })).not.toContain("team_config");
  });

  // ops-triage gates on `authorized` but NOT DM — it stays available in a guild channel.
  test("ops-triage tools visible to an authorized caller in a NON-private (guild) space", () => {
    const names = registry()
      .resolve(fakeSession({}), { surface: "slack", spaceId: "C1", isOwner: true, isPrivate: false, authorized: true })
      .map((e) => e.name);
    expect(names).toContain("search_logs");
    expect(names).toContain("file_linear_issue");
    expect(names).not.toContain("update_profile");
  });

  test("ops-triage tools hidden from a non-authorized caller even in a private space", () => {
    const names = registry()
      .resolve(fakeSession({}), { surface: "slack", spaceId: "T1", isOwner: false, isPrivate: true, authorized: false })
      .map((e) => e.name);
    expect(names).not.toContain("search_logs");
    expect(names).not.toContain("file_linear_issue");
  });

  describe("trustSpaceMembers end-to-end: an unlisted slack caller in a trusting team's space", () => {
    const prevTeams = config.teams;
    const TRUSTING_TEAMS: Record<string, TeamConfig> = {
      trusting: { spaces: [{ surface: "slack", spaceId: "T-TRUST" }], trustSpaceMembers: true },
    };
    beforeEach(() => {
      config.teams = TRUSTING_TEAMS;
    });
    afterEach(() => {
      config.teams = prevTeams;
    });

    test("resolves as authorized and the registry surfaces team_config", () => {
      const authorized = isAuthorized("slack", "U-WHOEVER", spaceKey("slack", "T-TRUST"));
      expect(authorized).toBe(true);

      const names = registry()
        .resolve(fakeSession({}), { surface: "slack", spaceId: "T-TRUST", authorized })
        .map((e) => e.name);
      expect(names).toContain("team_config");
    });
  });
});

describe("dispatch_local_task gating", () => {
  const discord = () => fakeSession({ discord: {} as never });
  const names = (space: Parameters<ReturnType<typeof registry>["resolve"]>[1], availability = AVAILABLE) =>
    registry(availability).resolve(discord(), space).map((e) => e.name);

  test("the owner sees it when the daemon token is configured", () => {
    expect(names({ ...SPACE, isOwner: true })).toContain("dispatch_local_task");
  });

  test("a trusted (authorized) member who isn't the owner never sees it", () => {
    expect(names({ ...SPACE, isOwner: false, authorized: true })).not.toContain("dispatch_local_task");
  });

  test("hidden when the token is unset or in auto-mod", () => {
    expect(names({ ...SPACE, isOwner: true }, { ...AVAILABLE, localDispatch: false })).not.toContain("dispatch_local_task");
    expect(names({ ...SPACE, isOwner: true, autoMod: true })).not.toContain("dispatch_local_task");
  });
});

describe("serverActions host gate", () => {
  const SERVER_ACTION_TOOLS = [
    "get_channel_config", "get_channel_tree", "get_role_details", "get_channel_permissions", "get_member_permissions",
    "get_server_settings", "get_automod_rule", "get_bot_permissions", "list_pending_approvals",
    "draft_channel_changes", "draft_permission_changes", "draft_role_changes", "draft_automod_changes", "draft_server_settings",
    "submit_changes", "discard_draft",
  ];
  const names = (hosts: ToolHosts, autoMod: boolean) =>
    registry()
      .resolve(fakeSession(hosts), { ...SPACE, autoMod })
      .map((e) => e.name);

  test("registered in ALL_TOOL_ENTRIES", () => {
    const all = ALL_TOOL_ENTRIES.map((e) => e.name);
    for (const name of SERVER_ACTION_TOOLS) expect(all).toContain(name);
  });

  test("included in a conversational turn when the host is present", () => {
    const resolved = names({ discord: {} as never, serverActions: {} as never }, false);
    for (const name of SERVER_ACTION_TOOLS) expect(resolved).toContain(name);
  });

  test("excluded from an auto-mod turn even with the host present", () => {
    const resolved = names({ discord: {} as never, serverActions: {} as never }, true);
    for (const name of SERVER_ACTION_TOOLS) expect(resolved).not.toContain(name);
  });

  test("excluded when the host is absent", () => {
    const resolved = names({ discord: {} as never }, false);
    for (const name of SERVER_ACTION_TOOLS) expect(resolved).not.toContain(name);
  });
});
