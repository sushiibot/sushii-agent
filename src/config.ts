export { type GuildConfig, getPermittedGuildIds, buildEmojiMap, resolvedModules } from "./guildConfig.ts";
import type { GuildConfig } from "./guildConfig.ts";
import type { PrincipalConfig } from "./orchestration/principals.ts";
import type { TeamConfig } from "./orchestration/teams.ts";
import { parseTeams, buildTeamIndex } from "./orchestration/teams.ts";
import { parseRelayUrls } from "./surfaces/buzz/relayUrl.ts";
import { getLogger } from "./logger.ts";
import { z } from "zod";

export { requireDiscordBotToken } from "./secrets.ts";

const logger = getLogger("config");

export interface Config {
  openaiBaseUrl: string;
  openaiModel: string;
  compactionModel: string;
  dreamModel: string;
  openaiContextLimit: number;
  databasePath: string;
  shutdownDrainMs: number;
  feedbackPath: string;
  /** Derived solely from each team's discord blocks (+ each discord space's own statusChannelId) —
   *  see teamGuildConfigs/applyStatusChannelOverrides. A guild not in any team has no entry. */
  guildConfig: Record<string, GuildConfig>;
  /** Manual cross-platform identity registry (principal → identities), hand-maintained in
   *  principals.json (path via PRINCIPALS_PATH). Missing/empty file + OWNER_DISCORD_ID set →
   *  a single owner principal is synthesized from it. Neither set → empty map, nobody is owner
   *  (default deny). See loadPrincipals below and orchestration/principals.ts. */
  principals: Record<string, PrincipalConfig>;
  /** Team grouping (team id → its spaces + per-team scoping), hand-maintained in teams.json
   *  (path via TEAMS_PATH). Empty/unset → unconfigured; ops-triage Linear routing falls through
   *  to the global default. See orchestration/teams.ts. */
  teams: Record<string, TeamConfig>;
  sushiiMcpUrl: string | undefined;
  /** Seeds the synthesized owner principal when principals.json is absent (see resolveOwnerPrincipals),
   *  and drives owner-DM routing in the Discord gateway. Does not itself gate any tool. */
  ownerDiscordId: string | undefined;
  linearTeamId: string | undefined;
  /** Grafana's own HTTP API — Loki/Tempo aren't independently reachable from sushii-agent's deploy host, so every log/trace query goes through Grafana's datasource-proxy at this base URL. */
  grafanaBaseUrl: string | undefined;
  discordOAuthClientId: string | undefined;
  discordOAuthRedirectUri: string | undefined;
  mcpBridgePort: number;
  /** Request the privileged MessageContent intent (DISCORD_MESSAGE_CONTENT=true). Off → guild message
   *  text is blank except for messages that mention the bot, so content-dependent features stand down. */
  discordMessageContent: boolean;
  buzz: {
    /** Relay base URLs (one community per relay). Comma-separated in BUZZ_RELAY_URL; empty lets the
     *  `buzz` CLI use its own default (http://localhost:3000). Each becomes its own poll loop. */
    relayUrls: string[];
    /** NIP-OA owner-attestation tag JSON (optional). */
    authTag: string | undefined;
    /** Display name the bot publishes for itself (kind:0 profile) on each relay. */
    displayName: string;
    /** Fallback avatar URL for the kind:0 profile, used for any relay space with no team
     *  `buzz.avatarUrl` (see orchestration/teams.ts's buzzAvatarFor). */
    avatarUrl: string | undefined;
  };
  sandbox: {
    socketPath: string | undefined;
    model: string;
    contextLimit: number;
    maxOutputTokens: number;
    maxConcurrent: number;
  };
  wikiSync: {
    repoUrl: string | undefined;
    cloneDir: string;
    inboxDir: string;
    agentDir: string;
    /** Bun.cron expression, e.g. "0 9 * * *" for daily at 9am UTC (Bun.cron schedules are always UTC). */
    cronSchedule: string;
    maxMessagesPerSweep: number;
    /** Independent of openaiModel -- must be vision-capable since wiki-sync reads image/PDF attachments from the inbox. */
    model: string;
    contextLimit: number;
    /** Per-turn output cap passed to the provider as max_tokens. Required by Pi's registerProvider API (no "unbounded" option). */
    maxOutputTokens: number;
  };
}

function optional(name: string, defaultValue: string): string {
  return process.env[name] ?? defaultValue;
}

function positiveInt(name: string, fallback: number): number {
  const value = Number(optional(name, String(fallback)));
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid positive integer in ${name}`);
  return value;
}

function optionalPort(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const port = parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port in env var ${name}: ${raw}`);
  }
  return port;
}

import { readFileSync } from "fs";

/** Reconciles a file-loaded principal registry with OWNER_DISCORD_ID. A non-empty registry is used
 *  as-is — never merged — but a declared owner whose discord identity differs from the env var only
 *  warns (the file wins). An empty registry (missing/empty file) with OWNER_DISCORD_ID set
 *  synthesizes a single owner principal from it; with neither set, the registry stays empty and
 *  nobody is owner (default deny). Factored out of loadPrincipals, with `warn` injectable, so
 *  synthesis/mismatch logic is testable without touching the filesystem or the real logger. */
export function resolveOwnerPrincipals(
  raw: Record<string, PrincipalConfig>,
  ownerDiscordId: string | undefined,
  warn: (ctx: Record<string, unknown>, msg: string) => void = (ctx, msg) => logger.warn(ctx, msg),
): Record<string, PrincipalConfig> {
  const ownerId = Object.keys(raw).find((id) => raw[id]?.owner === true);
  if (ownerId) {
    const fileOwnerDiscord = raw[ownerId]?.identities?.discord;
    if (ownerDiscordId && fileOwnerDiscord && fileOwnerDiscord !== ownerDiscordId) {
      warn(
        { principalId: ownerId, fileOwnerDiscord, ownerDiscordId },
        "principals.json owner's discord identity differs from OWNER_DISCORD_ID; the file wins",
      );
    }
    return raw;
  }
  if (Object.keys(raw).length === 0 && ownerDiscordId) {
    return { owner: { owner: true, identities: { discord: ownerDiscordId } } };
  }
  return raw;
}

/** Load + validate the manual principal registry. A missing DEFAULT file means "empty" (subject to
 *  OWNER_DISCORD_ID synthesis below); an explicitly-set PRINCIPALS_PATH that can't be read or parsed
 *  is a misconfiguration and throws. Enforces the at-most-one-owner invariant at load. */
function loadPrincipals(): Record<string, PrincipalConfig> {
  const explicit = process.env["PRINCIPALS_PATH"];
  const filePath = explicit ?? "./principals.json";
  let content: string | undefined;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (e) {
    if (explicit) throw new Error(`Failed to load principals from ${filePath}: ${e}`);
  }
  let raw: Record<string, PrincipalConfig> = {};
  if (content !== undefined) {
    try {
      raw = JSON.parse(content);
    } catch (e) {
      throw new Error(`Invalid principals JSON in ${filePath}: ${e}`);
    }
  }
  const owners = Object.keys(raw).filter((id) => raw[id]?.owner === true);
  if (owners.length > 1) {
    throw new Error(`principals: at most one principal may be owner (found ${owners.join(", ")})`);
  }
  return resolveOwnerPrincipals(raw, process.env["OWNER_DISCORD_ID"]);
}

function parseTeamsJson(content: string, filePath: string): Record<string, TeamConfig> {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (e) {
    throw new Error(`Invalid teams JSON in ${filePath}: ${e}`);
  }
  const teams = parseTeams(raw);
  buildTeamIndex(teams);
  return teams;
}

/** Load + validate the team grouping, the sole source of per-space configuration. TEAMS_PATH set →
 *  it wins outright, and a failure to read/parse it throws (an explicit path is a promise the file
 *  is there). Unset → `./teams.json` if present, else unconfigured (empty). The read and the parse
 *  are two separate try blocks: an unreadable default path is "no teams.json", but an existing,
 *  invalid one must still throw — teams.json is the only place a guild's config comes from now, so
 *  swallowing its parse error would silently strip every guild's config instead of failing loudly.
 *  `readFile` is injectable so this is testable without real files (mirrors resolveOwnerPrincipals's
 *  injectable `warn`). Shape validation and buzz spaceId normalization live in parseTeams (teams.ts);
 *  buildTeamIndex then runs on the normalized output so two spellings of one relay collide as a
 *  duplicate at boot, not later. */
export function resolveTeamsConfig(
  teamsPathEnv: string | undefined,
  readFile: (filePath: string) => string,
): Record<string, TeamConfig> {
  if (teamsPathEnv) {
    let content: string;
    try {
      content = readFile(teamsPathEnv);
    } catch (e) {
      throw new Error(`Failed to load teams from ${teamsPathEnv}: ${e}`);
    }
    return parseTeamsJson(content, teamsPathEnv);
  }

  let content: string;
  try {
    content = readFile("./teams.json");
  } catch {
    return {};
  }
  return parseTeamsJson(content, "./teams.json");
}

function loadTeams(): Record<string, TeamConfig> {
  return resolveTeamsConfig(process.env["TEAMS_PATH"], (p) => readFileSync(p, "utf8"));
}

/** Discord guild configs derived from team discord spaces, keyed by guild id: the space's inline
 *  `discord` block with its own `statusChannelId` (if any) folded in as `wiki.statusChannelId` — the
 *  one place wiki-sync looks for a guild's status channel. A discord space with no `discord` block
 *  gets no entry (never synthesized from just a statusChannelId with no `allowedRoles` — resolvedModules()
 *  defaulting to `["moderation"]` and command.ts's `hasAny(...guildConfig.allowedRoles)` would throw
 *  on undefined for a guild with no config at all). */
export function teamGuildConfigs(teams: Record<string, TeamConfig>): Record<string, GuildConfig> {
  const out: Record<string, GuildConfig> = {};
  for (const team of Object.values(teams)) {
    for (const space of team.spaces) {
      if (space.surface !== "discord" || !space.discord) continue;
      out[space.spaceId] = space.statusChannelId
        ? { ...space.discord, wiki: { ...space.discord.wiki, statusChannelId: space.statusChannelId } }
        : space.discord;
    }
  }
  return out;
}

// Teams load first so its discord blocks are available to derive guildConfig below — config.ts ↔
// teams.ts has a value-import cycle that's only safe because neither side dereferences the other at
// module top level; this stays inside loader functions.
const loadedTeams = loadTeams();
const derivedGuildConfig = teamGuildConfigs(loadedTeams);

// The sandbox subagent shares the vision model defaults with wiki-sync.
const wikiModel = optional("WIKI_SYNC_MODEL", "deepseek/deepseek-v4.1-flash");
const wikiContextLimit = positiveInt("WIKI_SYNC_CONTEXT_LIMIT", 800000);

export const config: Config = {
  openaiBaseUrl: optional("OPENAI_BASE_URL", "https://openrouter.ai/api/v1"),
  openaiModel: optional("OPENAI_MODEL", "openai/gpt-6-luna"),
  // Model for the compaction summarize-fold. Runs over long histories, so a cheap model is ideal;
  // empty falls back to openaiModel.
  compactionModel: optional("COMPACTION_MODEL", ""),
  dreamModel: optional("DREAM_MODEL", "deepseek/deepseek-v4.1-flash-1214"),
  openaiContextLimit: positiveInt("OPENAI_CONTEXT_LIMIT", 200000),
  shutdownDrainMs: positiveInt("SHUTDOWN_DRAIN_MS", 45_000),
  databasePath: optional("DATABASE_PATH", "./data/sushii-agent.db"),
  feedbackPath: optional("FEEDBACK_PATH", "./data/feedback"),
  guildConfig: derivedGuildConfig,
  principals: loadPrincipals(),
  teams: loadedTeams,
  sushiiMcpUrl: process.env["SUSHII_MCP_URL"],
  ownerDiscordId: process.env["OWNER_DISCORD_ID"],
  linearTeamId: process.env["LINEAR_TEAM_ID"],
  grafanaBaseUrl: process.env["GRAFANA_BASE_URL"],
  discordOAuthClientId: process.env["DISCORD_OAUTH_CLIENT_ID"],
  discordOAuthRedirectUri: process.env["DISCORD_OAUTH_REDIRECT_URI"],
  mcpBridgePort: optionalPort("MCP_BRIDGE_PORT", 8787),
  discordMessageContent: process.env["DISCORD_MESSAGE_CONTENT"] === "true",
  buzz: {
    relayUrls: parseRelayUrls(process.env["BUZZ_RELAY_URL"]),
    authTag: process.env["BUZZ_AUTH_TAG"],
    displayName: optional("BUZZ_DISPLAY_NAME", "sushii-agent"),
    avatarUrl: process.env["BUZZ_AVATAR_URL"],
  },
  sandbox: {
    socketPath: process.env["SANDBOX_SOCKET_PATH"]?.trim() || undefined,
    model: optional("SANDBOX_MODEL", wikiModel),
    contextLimit: positiveInt("SANDBOX_CONTEXT_LIMIT", 200_000),
    maxOutputTokens: positiveInt("SANDBOX_MAX_OUTPUT_TOKENS", 16384),
    maxConcurrent: positiveInt("SANDBOX_MAX_CONCURRENT", 1),
  },
  wikiSync: {
    repoUrl: process.env["WIKI_SYNC_REPO_URL"],
    cloneDir: optional("WIKI_SYNC_CLONE_DIR", "./data/wiki-sync/repo"),
    inboxDir: optional("WIKI_SYNC_INBOX_DIR", "./data/wiki-sync/inbox"),
    agentDir: optional("WIKI_SYNC_AGENT_DIR", "./data/wiki-sync/agent"),
    cronSchedule: optional("WIKI_SYNC_CRON_SCHEDULE", "0 9 * * *"),
    maxMessagesPerSweep: positiveInt("WIKI_SYNC_MAX_MESSAGES_PER_SWEEP", 5000),
    // deepseek/deepseek-v4.1-flash: vision-capable (input_modalities: text, image) on
    // OpenRouter -- pin this explicit versioned slug, not an unversioned -latest alias (e.g.
    // deepseek/deepseek-flash-latest), which floats to whatever's newest and could silently
    // change behavior underneath a fixed price/config.
    model: wikiModel,
    // Fallback for the default vision model if neither OpenRouter nor the Pi registry has metadata.
    contextLimit: wikiContextLimit,
    // A real per-turn output cap, not the model's full completion ceiling -- pi-ai falls back to
    // this value as the request's max_tokens whenever a call doesn't set its own (see
    // clampMaxTokensToContext), and it also becomes compaction's reserveTokens. Setting it to the
    // model's entire max_completion_tokens made every request's max_tokens alone equal the whole
    // context window, so any non-empty prompt pushed prompt_tokens + max_tokens past the model's
    // real ceiling and got rejected before generating anything. 64k is generous for a wiki-edit
    // turn (markdown file writes) while leaving most of contextLimit for actual input.
    maxOutputTokens: positiveInt("WIKI_SYNC_MAX_OUTPUT_TOKENS", 65536),
  },
};
