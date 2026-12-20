import * as nip19 from "nostr-tools/nip19";
import { trace } from "@opentelemetry/api";
import type { ActiveRun, AgentCore, ConversationRef, FsHost, InboundMessage, SandboxHost } from "../../core/contracts.ts";
import { SurfaceHandlers } from "../../shutdown.ts";
import { getLogger } from "../../logger.ts";
import { channelIdOf, type BuzzChannel, type BuzzClient, type BuzzEvent } from "./buzzClient.ts";
import { BuzzSurfaceSession, segmentsToText } from "./session.ts";
import { BuzzToolProgress, type BuzzProgressRegistry } from "./progress.ts";

const logger = getLogger("surfaces/buzz/gateway");
const tracer = trace.getTracer("sushii-agent");

// Shown to the user when a turn fails or produces nothing — a failure is never silent (the 🍣 ack
// alone would leave the user unsure if the bot saw them). The trace id lets us correlate in Grafana.
const GENERIC_ERROR = "Sorry — something went wrong handling that.";
const EMPTY_REPLY = "I wasn't able to come up with a response to that.";

// The relay URL is the community, so a surface's conversations share one spaceId (memory + server
// context are scoped to it, analogous to a Discord guild). With multiple relays each gets its own
// spaceId so memory/context never bleed across communities.
const DEFAULT_SPACE_ID = "buzz";
const SURFACE = "buzz" as const;
// Sushi ack reacted onto a mention the moment it's picked up, as a "seen / working on it" signal.
const SEEN_EMOJI = "🍣";
// server_context column cap; keep the scanned blob under it.
const MAX_CONTEXT = 4000;
// Presence TTL on the relay is 180s, sized as 3x a 60s heartbeat so a single missed/late beat still
// refreshes in time. Match that 60s cadence — at 120s one missed beat (e.g. across a reconnect)
// lands past the TTL and flips the bot offline.
const PRESENCE_HEARTBEAT_MS = 60_000;

/** Renders the community's channels as a server-context blob (body only — the core wraps it). */
function formatCommunityContext(channels: BuzzChannel[]): string {
  if (!channels.length) return "This community has no channels visible to the bot yet.";
  const lines = channels.map((c) => {
    const meta = [c.topic, c.purpose].filter(Boolean).join(" — ");
    return meta ? `- #${c.name} (\`${c.id}\`): ${meta}` : `- #${c.name} (\`${c.id}\`)`;
  });
  return `Channels in this community:\n${lines.join("\n")}`;
}

/** Stable per-thread conversation key: the NIP-10 root event id, or the event's own id for a
 *  top-level mention (which becomes the thread root once we reply to it). */
function threadRootOf(event: BuzzEvent): string {
  const rootTag = event.tags.find((t) => t[0] === "e" && t[3] === "root");
  if (rootTag?.[1]) return rootTag[1];
  const anyE = event.tags.find((t) => t[0] === "e");
  if (anyE?.[1]) return anyE[1];
  return event.id;
}

/** Bech32 npub for a hex pubkey; returns null if encoding fails so a bad key never crashes startup. */
function safeNpub(hexPubkey: string): string | null {
  try {
    return nip19.npubEncode(hexPubkey);
  } catch {
    return null;
  }
}

/** Survivable backfill cursor (last-handled mention created_at), for reconnect + restart. Injected so
 *  the gateway is testable without the global DB; index.ts backs it with db/buzzState.ts. */
export interface CursorStore {
  get(): number;
  set(cursor: number): void;
}

/** Per-community server-context port (scoped to this surface's spaceId). Injected so the gateway is
 *  testable without the global DB; index.ts backs it with the shared SpaceMemoryStore. */
export interface ServerContextStore {
  get(): string | null;
  set(content: string): void;
}

export interface BuzzSurfaceDeps {
  core: AgentCore;
  client: BuzzClient;
  cursor: CursorStore;
  serverContext: ServerContextStore;
  /** Memory/server-context scope for this relay's community; defaults to "buzz" (single-relay). */
  spaceId?: string;
  /** If set, publish this as the bot's kind:0 display name on boot (best-effort). */
  displayName?: string;
  /** Which relay this loop serves, for log correlation across multiple surfaces. */
  relayLabel?: string;
  /** This community's wiki as an `fs` root, exposing read/search/list tools. Omitted → the community
   *  has no wiki access, so wiki readability is scoped per community by whether this is provided. */
  fsHost?: FsHost;
  sandboxHost?: SandboxHost;
  /** Live tool-progress registry (shared across relays on one hook bus). Omitted → no progress
   *  display; the turn still runs and errors are still reported. */
  progress?: BuzzProgressRegistry;
}

/** Starts the buzz mention subscription + presence heartbeat. Returns stop() (for tests/shutdown). */
export function startBuzzSurface(deps: BuzzSurfaceDeps) {
  const { core, client, cursor: cursorStore, serverContext, displayName, relayLabel } = deps;
  const spaceId = deps.spaceId ?? DEFAULT_SPACE_ID;
  logger.info({ relay: relayLabel }, "buzz surface starting");

  // First-run community scan, once per process, race-guarded (the subscription callback is concurrent
  // unlike the old sequential poll loop). In-flight scan is shared so concurrent mentions await it.
  let scanAttempted = false;
  let scanInFlight: Promise<void> | null = null;
  const ensureCommunityScanned = async (): Promise<void> => {
    if (serverContext.get() !== null) return;
    if (scanInFlight) { await scanInFlight; return; }
    if (scanAttempted) return;
    scanAttempted = true;
    scanInFlight = (async () => {
      try {
        const channels = await client.channelsList();
        serverContext.set(formatCommunityContext(channels).slice(0, MAX_CONTEXT));
        logger.info({ channelCount: channels.length, relay: relayLabel }, "buzz community scanned");
      } catch (err) {
        logger.warn({ err, relay: relayLabel }, "buzz community scan failed (awareness limited until restart)");
      }
    })();
    await scanInFlight;
    scanInFlight = null;
  };

  // The relay may backfill a trigger whose loop was checkpointed before the cursor advanced.
  const recovering = new Set<string>();
  const handleEvent = async (event: BuzzEvent): Promise<void> => {
    if (recovering.delete(event.id)) {
      cursorStore.set(Math.max(cursorStore.get(), event.createdAt));
      return;
    }
    const channelId = channelIdOf(event);
    if (!channelId) {
      logger.warn({ eventId: event.id }, "buzz mention has no channel (h) tag, skipping");
      return;
    }
    // Populate community context before the first answer (once per process, best-effort).
    await ensureCommunityScanned().catch(() => logger.warn("Directory unavailable, continuing without scan"));
    // React "seen" onto the mention (best-effort — a failed ack must never block the turn).
    try {
      await client.react(event.id, SEEN_EMOJI);
    } catch (err) {
      logger.warn({ err, eventId: event.id }, "buzz seen-reaction failed");
    }
    // Reply to the thread root, not the mention itself, so replies stay one level deep (Slack-style).
    const threadRoot = threadRootOf(event);
    // Route DM turns to the private per-user memory bucket, walled off like a Discord DM. Fail-closed:
    // an unresolved type is treated as private, which at worst under-recalls a public channel — never a
    // leak, since the private bucket is per-pubkey and shares no legacy store with the community space.
    const chType = await client.channelType(channelId);
    const isDm = chType === "dm" || chType === "unknown";
    const conversation: ConversationRef = {
      surface: SURFACE,
      spaceId,
      conversationId: threadRoot,
      isPrivate: isDm,
      // "unknown" makes isPrivate a fail-safe guess, not a confirmed private channel — a tool
      // gating disclosure on privacy (team_config) must not trust it.
      privacyUnverified: chType === "unknown",
    };
    const inbound: InboundMessage = {
      conversation,
      author: { surface: SURFACE, userId: event.pubkey, username: null },
      text: event.content,
      sentAt: new Date(event.createdAt * 1000),
      platform: { surface: "buzz" },
      deliveryMeta: { channelId, threadRoot, eventId: event.id },
    };

    await dispatch(inbound);
    // Persist the cursor for cross-restart backfill (the client tracks the in-process reconnect cursor).
    cursorStore.set(Math.max(cursorStore.get(), event.createdAt));
  };

  const handlers = new SurfaceHandlers();
  const tracking = new Set<string>();
  const dispatch = async (input: InboundMessage | ActiveRun) => {
    const { conversation, deliveryMeta } = input;
    if (!deliveryMeta || !("threadRoot" in deliveryMeta) || !deliveryMeta.channelId ||
        deliveryMeta.threadRoot !== conversation.conversationId || conversation.spaceId !== spaceId || conversation.surface !== SURFACE) {
      if ("initiator" in input) core.discardRecovery(input);
      logger.warn("Skipping invalid Buzz delivery route");
      return;
    }
    const { channelId, threadRoot, eventId } = deliveryMeta;
    if ("initiator" in input) {
      recovering.add(eventId);
      for (const queued of input.pendingQueue) {
        if (queued.deliveryMeta && "eventId" in queued.deliveryMeta) recovering.add(queued.deliveryMeta.eventId);
      }
    }
    const session = new BuzzSurfaceSession({
      client, ownPubkey: selfPubkey, channelId, replyToId: threadRoot,
      fsHost: deps.fsHost, sandboxHost: deps.sandboxHost,
    });
    await tracer.startActiveSpan("buzz.message", { attributes: { "buzz.channel_id": channelId, "buzz.relay": relayLabel ?? "" } }, async (span) => {
      const tracker = new BuzzToolProgress(client, channelId, threadRoot);
      const key = conversation.conversationId;
      const ownsTracker = !tracking.has(key);
      if (ownsTracker) {
        tracking.add(key);
        deps.progress?.track(conversation, tracker);
      }
      let errorText: string | undefined;
      try {
        const res = "initiator" in input
          ? await core.resumeInterrupted(input, session)
          : await core.handleInbound(input, session);
        if (res.status === "error") {
          logger.error({ eventId, message: res.message }, "buzz turn errored");
          errorText = `${GENERIC_ERROR}\n(trace: ${span.spanContext().traceId})`;
        } else if (res.status === "completed" && !segmentsToText(res.reply.segments).trim()) {
          // Mirror session.deliver's own drop condition, so we report exactly the replies it swallows.
          errorText = EMPTY_REPLY;
        }
      } catch (err) {
        logger.error({ err, eventId }, "buzz turn threw");
        errorText = `${GENERIC_ERROR}\n(trace: ${span.spanContext().traceId})`;
      } finally {
        await tracker.finalize(errorText).catch(() => {});
        if (ownsTracker) {
          tracking.delete(key);
          deps.progress?.untrack(conversation);
        }
        span.end();
      }
    });
  };

  let stopped = false;
  let selfPubkey = "";
  let subscription: { stop: () => void } | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  void (async () => {
    selfPubkey = await client.ownPubkey();
    if (stopped) return;
    logger.info({ ownPubkey: selfPubkey, npub: safeNpub(selfPubkey), relay: relayLabel }, "buzz identity resolved");

    if (displayName) {
      try { await client.setProfile(displayName); } catch (err) { logger.warn({ err, relay: relayLabel }, "buzz set-profile failed"); }
    }

    const announcePresence = async () => {
      try { await client.setPresence("online"); } catch (err) { logger.debug({ err, relay: relayLabel }, "buzz presence heartbeat failed"); }
    };
    if (stopped) return;
    await announcePresence();
    if (stopped) return;
    heartbeat = setInterval(() => void announcePresence(), PRESENCE_HEARTBEAT_MS);

    let cursor = cursorStore.get();
    if (cursor === 0) {
      // First ever run: start from now so we don't replay the entire channel history.
      cursor = Math.floor(Date.now() / 1000);
      cursorStore.set(cursor);
    }
    // Subscribe strictly after the last handled mention (the cursor is inclusive on the relay), so a
    // restart doesn't replay-and-re-answer the boundary mention. In-process reconnect dedups by id.
    const recover = () => {
      if (stopped) return;
      try {
        for (const run of core.listResumableRuns(SURFACE, spaceId)) {
          void handlers.track(dispatch(run)).catch(err => {
            core.discardRecovery(run);
            logger.error({ err, relay: relayLabel }, "Buzz recovery failed");
          });
        }
      } catch (err) {
        logger.error({ err, relay: relayLabel }, "Could not list Buzz runs");
      }
    };
    if (client.onceReady) client.onceReady(recover);
    else recover();
    subscription = client.subscribeMentions(cursor + 1, event => handlers.track(handleEvent(event)));
  })().catch(err => logger.error({ err, relay: relayLabel }, "Buzz startup failed"));

  return {
    drainHandlers: (timeoutMs: number) => handlers.drainHandlers(timeoutMs),
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (heartbeat) clearInterval(heartbeat);
      if (subscription) void client.setPresence("offline").catch(() => {});
      subscription?.stop();
    },
  };
}
