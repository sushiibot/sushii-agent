import { buildOpsTriagePromptSection } from "../modules/ops-triage/prompt.ts";
import { resolveTeam } from "./teams.ts";
import { wikiFor } from "../modules/wiki-sync/sources.ts";

export interface CapabilityTurn {
  surface: string;
  spaceId: string;
  userId: string;
  isPrivate: boolean;
  isOwner: boolean;
  /** Owner OR a trusted member of this space's team. */
  authorized: boolean;
  tools: string[];
}

const SURFACE_KIND_LABELS: Record<string, string> = {
  discord: "Discord guild",
  slack: "Slack workspace",
  buzz: "buzz relay",
};

/** "## Team" section for a space that belongs to a team: what the other spaces are (kinds,
 *  never raw ids), whether this space can read the team wiki, and the caller's standing. Undefined outside a
 *  team. Text is stable per space (no timestamps, no member ids) so the prefix stays cacheable. */
function buildTeamSection(t: CapabilityTurn): string | undefined {
  const team = resolveTeam(t.surface, t.spaceId);
  if (!team) return undefined;

  const kinds = [...new Set(team.spaces.map((s) => SURFACE_KIND_LABELS[s.surface] ?? s.surface))];
  const standing = t.isOwner ? "the owner" : t.authorized ? "a trusted member" : "a member";

  const lines = [
    "## Team",
    `This space is part of the team "${team.id}", spanning ${kinds.join(", ")}.`,
    `You are speaking with ${standing} of this team.`,
  ];
  if (wikiFor(t.surface, t.spaceId)?.reads) lines.push("This space can read the team's shared wiki.");
  return lines.join("\n");
}

// One line per capability, listed only when its tools resolved for this turn. The tool descriptions
// carry the how-to; this tells the model the capability exists so it reaches for it.
const CAPABILITY_LINES: { tools: string[]; line: string }[] = [
  { tools: ["web_search", "fetch_url_content"], line: "Search the web and read pages (web_search, fetch_url_content) for anything current or outside your knowledge." },
  { tools: ["search_files", "read_file", "list_files"], line: "Your team's shared knowledge base (wiki) (search_files, read_file, list_files): check it first for documented background, and cite the link it gives." },
  { tools: ["search_discussions"], line: "For prior debates, rationale, dates or who agreed, use search_discussions with short topic keywords. Check multiple threads, try history=true for older material, and fetch_channel_messages around promising anchors for details. Distinguish proposals from decisions, surface disagreement and cite exact msg: sources. Never treat a notebook as proof of what was said." },
  { tools: ["search_messages", "get_conversation_context", "fetch_channel_messages", "get_recent_activity"], line: "This server's message history and members (search_messages, get_conversation_context, fetch_channel_messages, get_user_profile and related): look things up instead of guessing." },
  { tools: ["read_pdf"], line: "Read PDF documents and visually inspect pages with screenshots or diagrams (read_pdf)." },
  { tools: ["sandbox_agent"], line: "Delegate shell work, scripting, multi-step analysis, data processing, or detailed document and image inspection to sandbox_agent. A task alone is enough. Send another task to steer or follow up in the same workspace during this turn." },
  { tools: ["inspect_image"], line: "Look at images and attachments (inspect_image)." },
  { tools: ["memory"], line: "Use memory to inspect shared reference notes. Use memory write for explicit requests to remember enduring server procedures or pointers. Background review handles group decisions. Never store case records or member profiles." },
  { tools: ["update_profile"], line: "Use update_profile only for an explicit owner DM request to set or forget reply style." },
  { tools: ["ask_question"], line: "Ask the user to pick between options (ask_question) when a choice is genuinely theirs." },
  { tools: ["team_config"], line: "Your team's configuration across its Discord/Slack/buzz spaces (team_config) — check it before answering questions about setup, personas, modules, or who can do what." },
];

export function renderCapabilityMap(tools: Set<string>): string | undefined {
  const lines = CAPABILITY_LINES.filter((c) => c.tools.some((name) => tools.has(name))).map((c) => `- ${c.line}`);
  return lines.length ? ["## What you can do here", ...lines].join("\n") : undefined;
}

/** Capability sections for this turn, derived from the tools that actually resolved: the capability
 *  map, the team, and ops when its tools are present. */
export function buildCapabilitySections(t: CapabilityTurn): string | undefined {
  const tools = new Set(t.tools);
  const ops = tools.has("search_logs") || tools.has("file_linear_issue") ? buildOpsTriagePromptSection() : undefined;
  const team = buildTeamSection(t);
  const parts = [renderCapabilityMap(tools), team, ops].filter((s): s is string => !!s);
  return parts.length ? parts.join("\n\n") : undefined;
}
