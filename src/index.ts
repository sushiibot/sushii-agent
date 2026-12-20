import { exitAfterBackoff } from "./crashBackoff.ts";
import type { Client } from "discord.js";
import { otelSDK } from "./telemetry.ts";
import { initDb, closeDb, getDb } from "./db/index.ts";
import { client } from "./discordClient.ts";
import { config, requireDiscordBotToken } from "./config.ts";
import { buildMcpHttpApp } from "./mcp/server/http.ts";
import { LocalDispatchHub, setLocalDispatchHub } from "./localDispatch/hub.ts";
import { LocalTaskStore } from "./localDispatch/store.ts";
import { createLocalDispatchRoute, type LocalDispatchRoute } from "./localDispatch/route.ts";
import { discordTaskNotifier } from "./localDispatch/discordNotifier.ts";
import logger from "./logger.ts";
import { drainForShutdown, stopWithin, type SurfaceHandlers } from "./shutdown.ts";
import { secrets } from "./secrets.ts";
import { openaiProvider } from "./agent/client.ts";
import { createAgentCore } from "./core/agentCore.ts";
import { createHookBus } from "./core/hooks.ts";
import { createConfiguredSandboxHost } from "./sandbox/host.ts";
import { createToolRegistry } from "./core/tools/registry.ts";
import { SqliteConversationStore } from "./core/stores/conversationStore.ts";
import { dirname, join } from "node:path";
import { MarkdownMemoryStore, migrateLegacyNotes } from "./core/stores/markdown.ts";
import { sharedKey } from "./core/memory/notebook.ts";
import { createSummarizeFoldCompactor } from "./core/compaction/index.ts";
import { createModelSummarizer } from "./agent/summarizer.ts";
import type { LanguageModelProvider } from "./core/contracts.ts";
import { BEHAVIOR_INSTRUCTIONS } from "./modules/moderation/prompt.ts";
import { buildCapabilitySections } from "./orchestration/capabilityPrompt.ts";
import { startDiscordSurface } from "./surfaces/discord/gateway.ts";
import { closeSharedSushiMcpClients } from "./surfaces/discord/hosts/sushiMcpHost.ts";
import { startWikiSyncScheduler } from "./modules/wiki-sync/index.ts";
import { createWikiFsHost } from "./modules/wiki-sync/wikiHost.ts";
import { getWikiSources, wikiFor } from "./modules/wiki-sync/sources.ts";
import { buzzAvatarFor } from "./orchestration/teams.ts";
import type { SlackWikiSyncClient } from "./surfaces/slack/wikiSync.ts";
import { makeCombinedWikiSourceContext } from "./surfaces/wikiSyncFactory.ts";
import { BUZZ_BEHAVIOR_INSTRUCTIONS } from "./surfaces/buzz/prompt.ts";
import { NostrBuzzClient } from "./surfaces/buzz/buzzClient.ts";
import { startBuzzSurface } from "./surfaces/buzz/gateway.ts";
import { registerBuzzProgressHooks } from "./surfaces/buzz/progress.ts";
import { getBuzzCursor, setBuzzCursor } from "./db/buzzState.ts";
import { createSlackApp } from "./surfaces/slack/connection.ts";
import { startSlackWithRecovery, superviseSlackApp } from "./surfaces/slack/supervisor.ts";
import { startSlackIngestion } from "./surfaces/slack/ingest.ts";
import { startSlackAgentLoop, type SlackAgentClient } from "./surfaces/slack/gateway.ts";
import { registerSlackProgressHooks } from "./surfaces/slack/progress.ts";
import { SLACK_BEHAVIOR_INSTRUCTIONS } from "./surfaces/slack/prompt.ts";
import type { App as SlackApp } from "@slack/bolt";

async function main() {
  logger.info("Starting sushii-agent...");
  const discordBotToken = requireDiscordBotToken();

  await initDb();
  logger.info("Database initialized");

  const db = getDb();
  const store = new SqliteConversationStore(db);
  const memory = new MarkdownMemoryStore(join(dirname(config.databasePath), "memory"));
  migrateLegacyNotes(db, memory);
  logger.info("Markdown notebooks ready");
  const hookBus = createHookBus();
  const model = Object.assign(openaiProvider(config.openaiModel), { contextLimit: config.openaiContextLimit }) as unknown as LanguageModelProvider;
  const tools = createToolRegistry();
  const sandboxHost = createConfiguredSandboxHost();
  const compactor = createSummarizeFoldCompactor({ summarize: createModelSummarizer() });
  const core = createAgentCore({
    model,
    store,
    memory,
    tools,
    hooks: hookBus,
    behavior: BEHAVIOR_INSTRUCTIONS,
    compactor,
    capabilitySections: buildCapabilitySections,
  });

  const cores = [core];
  const surfaces: Pick<SurfaceHandlers, "drainHandlers">[] = [];
  const buzzSurfaces: ReturnType<typeof startBuzzSurface>[] = [];

  // Discord can already be recovering turns while Slack authentication is pending.
  let slackApp: SlackApp | undefined;
  let stopMcp: (() => Promise<void>) | undefined;
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ timeoutMs: config.shutdownDrainMs }, "Draining active turns");
    await drainForShutdown(cores, surfaces, config.shutdownDrainMs);
    for (const surface of buzzSurfaces) surface.stop();
    await Promise.all([
      stopWithin("MCP bridge", () => stopMcp?.()),
      stopWithin("Discord", () => client.destroy()),
      stopWithin("Slack", () => slackApp?.stop()),
      stopWithin("sushii-mcp", closeSharedSushiMcpClients),
    ]);
    closeDb();
    await stopWithin("telemetry", () => otelSDK?.shutdown());
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // A wiki can be fed by several surfaces, so the sweep factory switches on the source's surface.
  // Slack is captured lazily (its client + workspace URL are resolved further down, after auth.test)
  // and read only at sweep time — cron/command sweeps run after startup, so the holder is set by then;
  // an unwired Slack source returns null and is skipped (scheduler handles null gracefully).
  let slackWiki: { client: SlackWikiSyncClient; workspaceUrl: string } | undefined;
  const makeWikiSourceContext = makeCombinedWikiSourceContext({
    discordClient: client as Client<true>,
    getSlack: () => slackWiki,
  });

  surfaces.push(startDiscordSurface({
    client: client as Client<true>,
    core,
    store,
    memory,
    hookBus,
    sandboxHost,
    makeWikiSourceContext,
  }));
  await client.login(discordBotToken);
  if (shuttingDown) return;

  // Non-conversational drivers bootstrap here, not inside a surface, so they don't depend on the
  // Discord gateway lifecycle (C14).
  startWikiSyncScheduler(makeWikiSourceContext);

  // Second surface: buzz. A separate AgentCore instance sharing the same store/memory/tools/model,
  // but with a plain buzz behavior (no Discord tokens) and its own hooks. It runs the portable
  // toolset, including the sandbox when configured. Disabled unless BUZZ_PRIVATE_KEY is set.
  // One key can serve multiple communities: one poll loop per relay URL, each with its own cursor
  // and memory space (communities are host-scoped and isolated), all sharing the one buzzCore.
  if (secrets.BUZZ_PRIVATE_KEY) {
    const privateKey = secrets.BUZZ_PRIVATE_KEY;
    // One hook bus + progress registry shared by every relay's surface (all share buzzCore). Wiring
    // the bus is what gives buzz live tool-progress + never-silent failures, parity with Discord.
    const buzzBus = createHookBus();
    const buzzProgress = registerBuzzProgressHooks(buzzBus);
    const buzzCore = createAgentCore({ model, store, memory, tools, hooks: buzzBus, behavior: BUZZ_BEHAVIOR_INSTRUCTIONS, compactor, capabilitySections: buildCapabilitySections });
    cores.push(buzzCore);
    // Empty list → one connection on the default relay (dev localhost), keyed "default".
    const relays = config.buzz.relayUrls.length ? config.buzz.relayUrls : [undefined];
    const wikiSources = getWikiSources();
    for (const relayUrl of relays) {
      const key = relayUrl ?? "default";
      const spaceId = relayUrl ? `buzz:${key}` : "buzz";
      // buzz media is auth-gated per relay, so each relay's profile points at its own avatar copy.
      const avatarUrl = buzzAvatarFor(spaceId);
      const buzzClient = new NostrBuzzClient({ privateKey, relayUrl, authTag: config.buzz.authTag, avatarUrl }, key);
      // A community reads a wiki only if its team space has a `wiki` role.
      const wiki = wikiFor("buzz", spaceId);
      if (wiki?.reads && !wikiSources.has(wiki.wikiId)) {
        logger.warn({ relay: key, wikiId: wiki.wikiId }, "buzz wiki has no configured source — its clone may be empty");
      }
      const fsHost = wiki?.reads ? createWikiFsHost(wiki.wikiId) : undefined;
      try {
        buzzSurfaces.push(startBuzzSurface({
          core: buzzCore,
          client: buzzClient,
          cursor: { get: () => getBuzzCursor(db, key), set: (c) => setBuzzCursor(db, key, c) },
          serverContext: { get: () => memory.getServerContext(sharedKey("buzz", spaceId)), set: (content) => memory.setServerContext(sharedKey("buzz", spaceId), content) },
          spaceId,
          displayName: config.buzz.displayName,
          relayLabel: key,
          fsHost,
          sandboxHost,
          progress: buzzProgress,
        }));
      } catch (err) {
        // A single unreachable / not-yet-admitted relay must not take down the bot or its siblings.
        logger.error({ err, relay: key }, "buzz surface failed to start for this relay");
      }
    }
  } else {
    logger.info("BUZZ_PRIVATE_KEY not set — buzz surface disabled");
  }

  surfaces.push(...buzzSurfaces);

  // Third surface: Slack (Phase 1 = raw ingestion only). The app is constructed once so a later
  // phase can attach an agent-loop consumer to the same instance before start(). Disabled unless
  // both tokens are set; any Slack failure is isolated so it can't take down Discord/buzz.
  if (secrets.SLACK_BOT_TOKEN && secrets.SLACK_APP_TOKEN) {
    try {
      const slack = createSlackApp({ botToken: secrets.SLACK_BOT_TOKEN, appToken: secrets.SLACK_APP_TOKEN });
      slackApp = slack.app;
      // Phase 1: durable ingestion of every message. Registered first, coexists with the agent loop.
      startSlackIngestion(slackApp, { db });

      // Phase 2: the agent loop, on its own hook bus + core (sharing store/memory/tools/model), so its
      // live tool-progress and never-silent failures match Discord/buzz. The workspace team id scopes
      // memory + server context (analogous to a Discord guild); DMs wall off via isPrivate.
      const slackBus = createHookBus();
      const slackProgress = registerSlackProgressHooks(slackBus);
      const slackCore = createAgentCore({ model, store, memory, tools, hooks: slackBus, behavior: SLACK_BEHAVIOR_INSTRUCTIONS, compactor, capabilitySections: buildCapabilitySections });
      cores.push(slackCore);
      const auth = await slackApp.client.auth.test();
      if (shuttingDown) return;
      const selfId = auth.user_id as string;
      const selfName = (auth.user as string) ?? "sushii";
      const teamId = auth.team_id as string;
      // Wire Slack as a wiki-sync source. auth.test().url is the workspace base URL (ends in "/"),
      // the prefix for archive permalinks. The combined factory reads this on the next sweep.
      if (auth.url) slackWiki = { client: slackApp.client as unknown as SlackWikiSyncClient, workspaceUrl: auth.url as string };
      // Expose read access to the wiki this workspace feeds (if any), mirroring buzz's per-community
      // wiki fs host — the Slack agent reads exactly the wiki it contributes to.
      const slackWikiAssignment = wikiFor("slack", teamId);
      const slackFsHost = slackWikiAssignment?.reads ? createWikiFsHost(slackWikiAssignment.wikiId) : undefined;
      const slackLoop = startSlackAgentLoop(slackApp, {
        core: slackCore,
        client: slackApp.client as unknown as SlackAgentClient,
        selfId,
        selfName,
        teamId,
        progress: slackProgress,
        fsHost: slackFsHost,
        sandboxHost,
      });

      surfaces.push(slackLoop);
      superviseSlackApp(slackApp, slack.receiver, { logger });
      startSlackWithRecovery(slackApp, slack.receiver, slackLoop.resumeInterrupted, logger);
      logger.info({ selfId, teamId }, "Slack ingestion + agent-loop surfaces started");
    } catch (err) {
      logger.error({ err }, "Slack surface failed to start");
      slackApp = undefined;
    }
  } else {
    logger.info("SLACK_BOT_TOKEN / SLACK_APP_TOKEN not set — Slack surface disabled");
  }

  if (shuttingDown) return;
  const mcpApp = buildMcpHttpApp(client as Client<true>);
  // MCP clients hold a GET open for server-initiated notifications that this stateless,
  // per-request transport never sends — the default 10s idle timeout logs a warning on every
  // one of those. 60s just quiets that noise; nothing here relies on the connection outliving it.
  let localDispatch: LocalDispatchRoute | undefined;
  if (secrets.LOCAL_DISPATCH_TOKEN) {
    const hub = new LocalDispatchHub(new LocalTaskStore(getDb()), discordTaskNotifier(client as Client<true>));
    setLocalDispatchHub(hub);
    localDispatch = createLocalDispatchRoute(hub, secrets.LOCAL_DISPATCH_TOKEN);
  }
  const mcpServer = Bun.serve({
    port: config.mcpBridgePort,
    idleTimeout: 60,
    fetch(req, server) {
      const routed = localDispatch?.handle(req, server);
      if (routed === null) return undefined;
      return routed ?? mcpApp.fetch(req, server);
    },
    websocket: localDispatch?.websocket ?? { message() {} },
  });
  stopMcp = () => mcpServer.stop(true);
  if (localDispatch) logger.info("Local dispatch WebSocket route enabled");
  logger.info({ port: mcpServer.port }, "MCP bridge HTTP server listening");
}

main().catch(async (err) => {
  logger.error({ err }, "Fatal error");
  await exitAfterBackoff("agent");
});
