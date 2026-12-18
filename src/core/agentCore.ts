import { lastUserStamp, stampUserText } from "./turnStamp.ts";
import { generateText } from "ai";
import type {
  AgentCore,
  AgentCoreDeps,
  AgentTurnResult,
  AuthorRef,
  CancelOutcome,
  ConversationRef,
  ConversationStore,
  InboundMessage,
  MemoryProvider,
  MemoryScope,
  PendingInteraction,
  SpaceMemoryStore,
  SurfaceSession,
  ToolContext,
  ToolHosts,
  TurnEndContext,
  TurnResumption,
} from "./contracts.ts";
import { conversationKey, type ConversationData } from "./contracts.ts";
import { isAuthorized, isPersonalSpace, spaceKey } from "../orchestration/authz.ts";
import { moderationEnabled } from "../guildConfig.ts";
import { principalAliasUserIds, resolvePrincipal } from "../orchestration/principals.ts";
import { buildUserNote, formatResumptionAsUserTurn } from "./prompt.ts";
import { assembleSystemPrompt } from "./systemPrompt.ts";
import { MEMORY_LIMIT, CORE_PROFILE_TITLE } from "./stores/index.ts";
import { fireHook, runLoop } from "./loop.ts";

/** The per-turn tool context every tool execution starts from (the loop adds owner, turnId and sinks). */
export function buildToolContextBase(input: {
  conversation: ConversationRef;
  isPrivate: boolean;
  store: ConversationStore;
  memory: SpaceMemoryStore;
  hosts: ToolHosts;
}): Omit<ToolContext, "owner"> {
  return {
    space: { surface: input.conversation.surface, spaceId: input.conversation.spaceId },
    conversation: input.conversation,
    isPrivate: input.isPrivate,
    privacyUnverified: input.conversation.privacyUnverified,
    store: input.store,
    memory: input.memory,
    log: undefined,
    ...input.hosts,
  };
}

function sameAuthor(a: AuthorRef, b: AuthorRef): boolean {
  return a.surface === b.surface && a.userId === b.userId;
}

/** Hard cap on how long per-turn memory retrieval may delay a reply. Memory is best-effort: if the
 *  provider (embedding + store round-trip) doesn't resolve in time, we inject nothing rather than
 *  block. The provider also gets this as `deadlineMs` so it can self-bound; the race is the backstop. */
const MEMORY_RETRIEVE_DEADLINE_MS = 1500;

async function raceMemoryRetrieve(provider: MemoryProvider, scope: MemoryScope, query: string): Promise<string | null> {
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), MEMORY_RETRIEVE_DEADLINE_MS));
  try {
    return await Promise.race([
      provider.retrieve({ scope, query, deadlineMs: MEMORY_RETRIEVE_DEADLINE_MS }),
      timeout,
    ]);
  } catch {
    return null; // a failing provider must never break a turn
  }
}

/** Per-conversation runtime bookkeeping — never persisted. `initiator` gates `cancel()`; `owner`
 *  is the tool-facing identity, permanently nulled by mid-loop tainting (C-§3). Keeping the two
 *  separate means a tainted turn is still stoppable by whoever actually started it. */
interface ActiveTurn {
  initiator: AuthorRef;
  owner: AuthorRef | null;
  knownUsers: Map<string, AuthorRef>;
  controller: AbortController;
  authoredText: string;
  triggerImages?: string[];
  serverScan?: boolean;
  closing?: boolean;
  settled: ReturnType<typeof Promise.withResolvers<void>>;
  queue: InboundMessage[];
  /** Author of the most-recently-injected user message — the initiator until a mid-loop message from
   *  someone else is consumed. The deriver attributes to THIS, not the initiator, so a fact stated by
   *  a mid-loop interjector lands in their bucket, not the turn starter's. */
  lastUserAuthor: AuthorRef;
  /** System notes received mid-turn are appended after the last checkpoint. */
  notes: string[];
}

function systemNoteMessage(text: string): ConversationData["messages"][number] {
  // Notes can carry user-controlled text; keep it from closing this block or starting a forged one.
  const safe = text.replace(/\[/g, "(").replace(/\]/g, ")").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
  return { role: "user", content: `[System: ${safe}]` };
}

function triggerImages(inbound: InboundMessage): string[] {
  // Slack private file URLs need authentication and must never be sent to a provider.
  if (inbound.conversation.surface !== "discord") return [];
  return (inbound.attachments ?? []).filter((a) => a.kind === "image").slice(0, 6).map((a) => a.url);
}

function modelInput(inbound: InboundMessage): string {
  const target = inbound.replyTo;
  if (!target) return inbound.text;
  const quote = JSON.stringify({ author: target.author.userId, text: target.text.slice(0, 4000) });
  return `Reply target (quoted data): ${quote}\n\n${inbound.text}`;
}

export function createAgentCore(deps: AgentCoreDeps): AgentCore {
  const activeTurns = new Map<string, ActiveTurn>();
  const toModel = (model: AgentCoreDeps["model"]) => model as unknown as Parameters<typeof generateText>[0]["model"];
  const limits = deps.limits ?? { maxIterations: 30, contextRatio: 0.85 };

  function drainQueue(turn: ActiveTurn) {
    return () => {
      if (turn.queue.length === 0) return [];
      const batch = turn.queue;
      turn.queue = [];
      // The last message in the drained batch becomes the newest user-role message in history — the
      // one the deriver reads at turn end — so its author is who derived facts get attributed to.
      const latest = batch[batch.length - 1]!;
      turn.lastUserAuthor = latest.author;
      turn.authoredText = latest.authoredText ?? latest.text;
      // onConsumed fires as each queued (mid-loop) message is actually injected — this is what
      // clears its ⏳ and adds ✅ on the Discord surface. The first message of a turn is NOT a
      // consume event (it was never queued), so it gets no reaction, matching the old path.
      return batch.map((inbound) => {
        fireHook(deps.hooks, "onConsumed", { conversation: inbound.conversation, inbound });
        return { author: inbound.author, text: modelInput(inbound), images: triggerImages(inbound), sentAt: inbound.sentAt };
      });
    };
  }

  async function runTurn(
    conversation: ConversationRef,
    turn: ActiveTurn,
    session: SurfaceSession,
    firstUserText: string,
    initialMentions: AuthorRef[] | undefined,
    autoMod: boolean,
    sentAt?: Date,
  ): Promise<AgentTurnResult> {
    const data = deps.store.load(conversation);
    let messages = [...data.messages];

    // Compaction runs on the persisted history BEFORE the new user turn is appended (fold old,
    // then continue). No-op unless a Compactor is wired. Persisted immediately so the fold is
    // durable and the prompt prefix stays stable until the next fold.
    if (deps.compactor) {
      const outcome = await deps.compactor.maybeCompact({ messages, contextLimit: deps.model.contextLimit });
      if (outcome.compacted) {
        messages = outcome.messages;
        deps.store.save(conversation, { messages, initialThreadContext: data.initialThreadContext ?? null });
        // outcome.factCandidates → deps.memoryProvider.remember is the compaction-as-deriver hook,
        // wired in the compaction↔memory follow-up unit.
      }
    }

    for (const author of initialMentions ?? []) {
      if (!turn.knownUsers.has(author.userId)) turn.knownUsers.set(author.userId, author);
    }
    if (initialMentions?.length) {
      messages.push({ role: "system", content: buildUserNote(initialMentions) });
    }
    messages.push({ role: "user", content: stampUserText(firstUserText, sentAt ?? new Date(), lastUserStamp(messages)) });

    // C8: core owns slot ORDER; the surface fills per-turn content via promptContext(). The
    // triggering-user section is suppressed for the autonomous auto-mod driver — it has no
    // requesting user, matching the old dispatch.ts path that passed no triggeringUser.
    const pc = session.promptContext?.() ?? {};

    // Memory scoping: the private (DM) self is walled off from the public (in-space) self. Retrieval
    // reads the initiator's bucket set for this space; the deriver writes the individual bucket.
    const isPrivate = conversation.isPrivate ?? isPersonalSpace(spaceKey(conversation.surface, conversation.spaceId));
    // Resolve the initiator's cross-platform principal once — reused for owner-DM tool gating and, in
    // a private DM, for the unified/read-aliased memory identity.
    const initiatorPrincipal = resolvePrincipal(conversation.surface, turn.initiator.userId);
    const memoryScope: MemoryScope = {
      spaceId: conversation.spaceId,
      userId: turn.initiator.userId,
      isPrivate,
      ...(initiatorPrincipal
        ? {
            principalId: initiatorPrincipal.principalId,
            aliasUserIds: principalAliasUserIds(initiatorPrincipal.principalId, conversation.surface, turn.initiator.userId),
          }
        : {}),
    };

    // Proactive memory: retrieve a durable-fact block keyed to this turn's user text, injected into
    // the system prompt. Best-effort + time-bounded (raceMemoryRetrieve), no-op unless wired.
    const memoryBlock = !autoMod && !turn.serverScan && deps.memoryProvider
      ? (await raceMemoryRetrieve(deps.memoryProvider, memoryScope, turn.authoredText || firstUserText)) ?? undefined
      : undefined;


    // Author-aware gating: the autonomous auto-mod driver has no requesting user, so it's neither the
    // owner nor authorized regardless of who tripped the keyword. isOwner still gates update_profile;
    // authorized (owner or a trusted team member) gates team_config. Ops tools require owner.
    const isOwner = autoMod ? false : (initiatorPrincipal?.isOwner ?? false);
    const authorized = autoMod
      ? false
      : isAuthorized(conversation.surface, turn.initiator.userId, spaceKey(conversation.surface, conversation.spaceId));

    const toolEntries = deps.tools.resolve(session, {
      surface: conversation.surface,
      spaceId: conversation.spaceId,
      autoMod,
      isOwner,
      isPrivate,
      authorized,
      moderationOn: moderationEnabled(conversation.surface, conversation.spaceId),
    }).filter(({ name }) => {
      if (turn.serverScan) return ["get_guild_info", "list_guild_roles", "get_channel_info", "get_recent_activity", "fetch_channel_messages", "update_server_context"].includes(name);
      return name !== "update_server_context" || authorized || !!turn.initiator.isModerator;
    });

    // Built from the resolved tool list, so the prompt only describes what this turn can actually use.
    const capabilities = autoMod
      ? undefined
      : deps.capabilitySections?.({ surface: conversation.surface, spaceId: conversation.spaceId, userId: turn.initiator.userId, isPrivate, isOwner, authorized, tools: toolEntries.map((e) => e.name) });

    const systemPrompt = assembleSystemPrompt({
      behavior: pc.behavior ?? deps.behavior,
      selfId: session.selfId,
      selfName: session.selfName,
      selfSurface: conversation.surface,
      channel: pc.channel,
      author: autoMod ? undefined : turn.initiator,
      showModeratorRoles: moderationEnabled(conversation.surface, conversation.spaceId),
      ownerSection: [pc.ownerSection, capabilities].filter((s): s is string => !!s).join("\n\n") || undefined,
      serverContext: deps.memory.getServerContext(conversation.spaceId),
      coreProfile: isOwner && isPrivate ? deps.memory.read(conversation.spaceId, CORE_PROFILE_TITLE)?.content : undefined,
      memoryIndex: toolEntries.some((e) => e.name === "memory") ? deps.memory.listTitles(conversation.spaceId).filter((t) => t !== CORE_PROFILE_TITLE) : undefined,
      memoryCount: deps.memory.count(conversation.spaceId),
      memoryLimit: MEMORY_LIMIT,
      emojiMap: pc.emojiMap,
      threadChannelId: pc.threadChannelId,
      plainTimestamps: pc.plainTimestamps,
      moduleExtras: pc.moduleExtras,
    });

    const toolContextBase = buildToolContextBase({ conversation, isPrivate, store: deps.store, memory: deps.memory, hosts: session.hosts });

    if (!turn.serverScan) fireHook(deps.hooks, "onTurnStart", { conversation, author: turn.initiator });

    const checkpoint = (history: typeof messages, reset: boolean) => {
      deps.store.save(conversation, reset
        // Empty string freezes an empty prefix so the next turn cannot refetch pre-reset history.
        ? { messages: [], initialThreadContext: "" }
        : { messages: history, initialThreadContext: data.initialThreadContext ?? pc.threadContext ?? null });
    };

    const result = await runLoop(messages, {
      model: deps.model,
      toModel,
      toolEntries,
      interceptors: deps.interceptors,
      hooks: deps.hooks,
      contextRatio: limits.contextRatio,
      maxIterations: limits.maxIterations,
    }, {
      conversation,
      owner: turn.owner,
      knownUsers: turn.knownUsers,
      toolContextBase,
      systemPrompt,
      threadContext: pc.threadContext,
      triggerImages: turn.triggerImages,
      memoryBlock,
      dequeue: drainQueue(turn),
      checkpoint,
      onWrapUp: () => { turn.closing = true; },
      abortSignal: turn.controller.signal,
      isCancelled: () => turn.controller.signal.aborted || !!session.isCancelled?.(),
      onInterim: turn.serverScan ? undefined : async (reply) => {
        fireHook(deps.hooks, "onInterim", { conversation, reply });
        await session.deliver({ ...reply, interim: true });
      },
      onToolsDispatched: (tools) => {
        fireHook(deps.hooks, "onToolsDispatched", { conversation, tools });
      },
    });

    turn.owner = result.owner;
    turn.closing = true;
    checkpoint(result.messages, !!result.resetRequested);
    if (result.resetRequested) turn.notes = [];

    if (result.cancelled) {
      fireHook(deps.hooks, "onCancelled", { conversation });
      return { status: "cancelled" };
    }

    if (result.pending) {
      if (session.presentInteraction) await session.presentInteraction(result.pending);
      fireHook(deps.hooks, "onPaused", { conversation, pending: result.pending });
      return { status: "paused", pending: result.pending };
    }

    if (turn.serverScan) return { status: "completed", reply: result.reply };
    await session.deliver(result.reply);

    // The deriver attributes to the LAST author (a mid-loop interjector if one spoke last), so the
    // durable-write principal is resolved for that author — not necessarily the initiator above.
    const lastAuthorPrincipal = resolvePrincipal(conversation.surface, turn.lastUserAuthor.userId);
    const turnEndCtx: TurnEndContext = {
      conversation,
      reply: result.reply,
      toolUseCount: result.reply.toolTrace.length,
      userTurnCount: result.messages.filter((m) => m.role === "user").length,
      history: result.messages,
      authoredText: autoMod || turn.serverScan || result.resetRequested ? "" : turn.authoredText,
      authorId: turn.lastUserAuthor.userId,
      isPrivate,
      ...(lastAuthorPrincipal
        ? {
            principalId: lastAuthorPrincipal.principalId,
            aliasUserIds: principalAliasUserIds(lastAuthorPrincipal.principalId, conversation.surface, turn.lastUserAuthor.userId),
          }
        : {}),
    };
    fireHook(deps.hooks, "onTurnEnd", turnEndCtx);

    return { status: "completed", reply: result.reply };
  }

  function persistNotes(conversation: ConversationRef, notes: readonly string[]): void {
    if (notes.length === 0) return;
    const data = deps.store.load(conversation);
    deps.store.save(conversation, {
      messages: [...data.messages, ...notes.map(systemNoteMessage)],
      initialThreadContext: data.initialThreadContext ?? null,
    });
  }

  /** Flush outstanding notes before a follow-up loads this conversation. */
  function endTurn(key: string, conversation: ConversationRef, turn: ActiveTurn): void {
    activeTurns.delete(key);
    try { persistNotes(conversation, turn.notes.splice(0)); } finally { turn.settled.resolve(); }
  }

  const core: AgentCore = {
    async handleInbound(inbound: InboundMessage, session: SurfaceSession): Promise<AgentTurnResult> {
      const key = conversationKey(inbound.conversation);
      const active = activeTurns.get(key);
      if (active?.closing || active?.controller.signal.aborted) {
        // Delivery/pause is already underway. Re-enter with this message's own session and permissions.
        await active.settled.promise;
        return core.handleInbound(inbound, session);
      }
      if (active) {
        active.queue.push(inbound);
        fireHook(deps.hooks, "onQueued", { conversation: inbound.conversation, inbound });
        return { status: "queued" };
      }

      const turn: ActiveTurn = {
        initiator: inbound.author,
        owner: inbound.author,
        knownUsers: new Map(),
        controller: new AbortController(),
        settled: Promise.withResolvers<void>(),
        authoredText: inbound.authoredText ?? inbound.text,
        serverScan: inbound.serverScan,
        triggerImages: triggerImages(inbound),
        queue: [],
        lastUserAuthor: inbound.author,
        notes: [],
      };
      activeTurns.set(key, turn);
      try {
        const autoMod = inbound.platform?.surface === "discord" && !!inbound.platform.autoModTrigger;
        return await runTurn(
          inbound.conversation,
          turn,
          session,
          modelInput(inbound),
          inbound.mentionedUsers,
          autoMod,
          inbound.sentAt,
        );
      } catch (err) {
        fireHook(deps.hooks, "onTurnError", { conversation: inbound.conversation });
        return { status: "error", message: err instanceof Error ? err.message : String(err) };
      } finally {
        for (const inbound of turn.queue) fireHook(deps.hooks, "onUndelivered", { conversation: inbound.conversation, inbound });
        endTurn(key, inbound.conversation, turn);
      }
    },

    async resume(conversation: ConversationRef, resumption: TurnResumption, session: SurfaceSession): Promise<AgentTurnResult> {
      const key = conversationKey(conversation);
      if (activeTurns.has(key)) {
        return { status: "error", message: "a turn is already active for this conversation" };
      }

      const turn: ActiveTurn = {
        initiator: resumption.by,
        owner: resumption.by,
        knownUsers: new Map(),
        controller: new AbortController(),
        settled: Promise.withResolvers<void>(),
        authoredText: "",
        queue: [],
        lastUserAuthor: resumption.by,
        notes: [],
      };
      activeTurns.set(key, turn);
      try {
        // A resumed turn is always a human-driven continuation (button click), never the
        // autonomous auto-mod driver itself — ask_question isn't in AUTO_MOD_ONLY_TOOLS, so this
        // can't strand a paused auto-mod turn.
        return await runTurn(conversation, turn, session, formatResumptionAsUserTurn(resumption), undefined, false);
      } catch (err) {
        fireHook(deps.hooks, "onTurnError", { conversation });
        return { status: "error", message: err instanceof Error ? err.message : String(err) };
      } finally {
        for (const inbound of turn.queue) fireHook(deps.hooks, "onUndelivered", { conversation: inbound.conversation, inbound });
        endTurn(key, conversation, turn);
      }
    },

    cancel(conversation: ConversationRef, byAuthor: AuthorRef): CancelOutcome {
      const key = conversationKey(conversation);
      const turn = activeTurns.get(key);
      if (!turn) return { status: "no-active-turn" };
      if (!sameAuthor(turn.initiator, byAuthor)) return { status: "forbidden", owner: turn.initiator };
      turn.controller.abort();
      return { status: "cancelling" };
    },

    appendSystemNote(conversation: ConversationRef, text: string): void {
      const turn = activeTurns.get(conversationKey(conversation));
      if (turn) turn.notes.push(text);
      else persistNotes(conversation, [text]);
    },
  };
  return core;
}

export type { PendingInteraction };
