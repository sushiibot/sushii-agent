// ToolRegistry impl (contracts.ts §7). Filters by hosts-present + capabilities, then by the
// same config/mode gates the pre-multi-surface resolveToolEntries (src/agent/loop.ts) applied —
// the A/B/C surface-category matrix beyond that is deferred to U6.
import type { SurfaceId, ToolEntry, ToolHosts, ToolRegistry, SurfaceSession } from "../contracts.ts";
import { config } from "../../config.ts";
import { secrets } from "../../secrets.ts";
import "./hosts.ts";
import { MESSAGE_CACHE_TOOL_ENTRIES } from "./messageCache/tools.ts";
import { PORTABLE_TOOL_ENTRIES } from "./portable/tools.ts";
import { MCP_TOOL_ENTRIES } from "./mcp/tools.ts";
import { OPS_TRIAGE_TOOL_ENTRIES } from "./opsTriage/tools.ts";
import { DISCORD_TOOL_ENTRIES } from "./discord/tools.ts";
import { deleteUserMessagesEntry } from "./discord/deleteUserMessages.ts";
import { FS_TOOL_ENTRIES } from "./fs/tools.ts";
import { TEAM_TOOL_ENTRIES } from "./team/tools.ts";
import { LOCAL_DISPATCH_TOOL_ENTRIES } from "./localDispatch/tools.ts";
import { SERVER_ACTIONS_TOOL_ENTRIES } from "./serverActions/tools.ts";
import { sandboxAgentEntry } from "./sandbox/sandboxAgent.ts";

export const ALL_TOOL_ENTRIES: ToolEntry<keyof ToolHosts>[] = [
  ...MESSAGE_CACHE_TOOL_ENTRIES,
  ...PORTABLE_TOOL_ENTRIES,
  ...MCP_TOOL_ENTRIES,
  ...OPS_TRIAGE_TOOL_ENTRIES,
  ...DISCORD_TOOL_ENTRIES,
  ...FS_TOOL_ENTRIES,
  ...TEAM_TOOL_ENTRIES,
  ...LOCAL_DISPATCH_TOOL_ENTRIES,
  ...SERVER_ACTIONS_TOOL_ENTRIES,
  deleteUserMessagesEntry,
  sandboxAgentEntry,
];

/** Restricted to the autonomous auto-mod driver — a conversational request must never see these. */
const AUTO_MOD_ONLY_TOOLS = new Set(["timeout_member", "delete_user_messages", "send_alert_message"]);
/** Conversational moderation tools, gated on the moderation module now that the entry gate no
 *  longer implies it — a guild that opts out of moderation loses these along with the auto-mod
 *  trigger and prompt lines, not just chat access. */
const MODERATION_MODULE_TOOLS = new Set(["list_automod_rules", "search_audit_log"]);
const AUTOMOD_EXCLUDED = new Set([
  "read_pdf", "sandbox_agent", "search_discussions", "memory", "update_server_context", "update_profile", "reset_conversation", "ask_question",
]);
const EXA_TOOLS = new Set(["web_search", "fetch_url_content"]);
const GRAFANA_TOOLS = new Set(["search_logs", "get_trace"]);
const LINEAR_TOOLS = new Set(["file_linear_issue", "get_issue_status", "list_triaged_issues"]);

/** Config-key gates, resolved once per `resolve()` call rather than baked into the class — lets
 *  a caller (tests, U4's wiring) supply availability directly instead of the registry reaching
 *  into the global `config` singleton itself. */
export interface ToolAvailability {
  exa: boolean;
  grafanaBaseUrl: boolean;
  linear: boolean;
  localDispatch: boolean;
}

function defaultAvailability(): ToolAvailability {
  return {
    exa: !!secrets.EXA_API_KEY,
    grafanaBaseUrl: !!config.grafanaBaseUrl,
    linear: !!(secrets.LINEAR_API_KEY && config.linearTeamId),
    localDispatch: !!secrets.LOCAL_DISPATCH_TOKEN,
  };
}

function hostsSatisfied(entry: ToolEntry<keyof ToolHosts>, hosts: ToolHosts): boolean {
  return entry.requiresHosts.every((h) => hosts[h] !== undefined);
}

function capabilitiesSatisfied(entry: ToolEntry<keyof ToolHosts>, session: SurfaceSession): boolean {
  return (entry.requiresCapabilities ?? []).every((c) => session.capabilities[c]);
}

export class CoreToolRegistry implements ToolRegistry {
  constructor(
    private readonly entries: ToolEntry<keyof ToolHosts>[] = ALL_TOOL_ENTRIES,
    private readonly availability: () => ToolAvailability = defaultAvailability,
  ) {}

  resolve(
    session: SurfaceSession,
    space: { surface: SurfaceId; spaceId: string; autoMod?: boolean; isOwner?: boolean; isPrivate?: boolean; authorized?: boolean; moderationOn?: boolean },
  ): ToolEntry<keyof ToolHosts>[] {
    const autoMod = space.autoMod ?? false;
    const moderationOn = space.moderationOn ?? false;
    const a = this.availability();

    // Match the execution-time owner check so trusted members never see unusable ops tools.
    const profileAllowed = space.isOwner === true && space.isPrivate === true;
    const opsOwnerAllowed = !autoMod && space.isOwner === true;

    return this.entries
      .filter((entry) => hostsSatisfied(entry, session.hosts) && capabilitiesSatisfied(entry, session))
      .filter((entry) => !autoMod || !AUTOMOD_EXCLUDED.has(entry.name))
      .filter((entry) => autoMod || !AUTO_MOD_ONLY_TOOLS.has(entry.name))
      .filter((entry) => moderationOn || autoMod || !MODERATION_MODULE_TOOLS.has(entry.name))
      .filter((entry) => a.exa || !EXA_TOOLS.has(entry.name))
      .filter((entry) => opsOwnerAllowed || !(GRAFANA_TOOLS.has(entry.name) || LINEAR_TOOLS.has(entry.name)))
      .filter((entry) => a.grafanaBaseUrl || !GRAFANA_TOOLS.has(entry.name))
      .filter((entry) => a.linear || !LINEAR_TOOLS.has(entry.name))
      .filter((entry) => entry.name !== "team_config" || (!autoMod && space.authorized === true))
      // Auto-mod turns read attacker-controlled message text; config proposals must stay out of reach.
      .filter((entry) => !autoMod || !(entry.requiresHosts as readonly string[]).includes("serverActions"))
      .filter((entry) => entry.name !== "dispatch_local_task" || (!autoMod && space.isOwner === true && a.localDispatch))
      // Core-profile editing is DM-first: available only in a personal/DM space (owner-only once the
      // registry is configured); per-environment / per-user guild profiles are a deferred follow-up.
      .filter((entry) => entry.name !== "update_profile" || profileAllowed);
  }
}

export function createToolRegistry(entries?: ToolEntry<keyof ToolHosts>[], availability?: () => ToolAvailability): ToolRegistry {
  return new CoreToolRegistry(entries, availability);
}
