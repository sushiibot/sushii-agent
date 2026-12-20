import { lastUserStamp, stampUserText } from "./turnStamp.ts";
import { generateText } from "ai";
import type {
  ActiveRun,
  AgentCore,
  AgentCoreDeps,
  AgentTurnResult,
  AuthorRef,
  CancelOutcome,
  ConversationRef,
  ConversationStore,
  InboundMessage,
  PendingInteraction,
  SpaceMemoryStore,
  SurfaceSession,
  ToolContext,
  ToolHosts,
  TurnEndContext,
} from "./contracts.ts";
import { conversationKey, MAX_RESUME_ATTEMPTS, type ConversationData } from "./contracts.ts";
import { isAuthorized, isPersonalSpace, spaceKey } from "../orchestration/authz.ts";
import { moderationEnabled } from "../guildConfig.ts";
import { principalAliasUserIds, resolvePrincipal } from "../orchestration/principals.ts";
import { buildUserNote, formatResumptionAsUserTurn } from "./prompt.ts";
import { assembleSystemPrompt } from "./systemPrompt.ts";
import { notebookKey, NOTE_POLICY, recallNotebook, RecentRecall, type Notebook } from "./memory/notebook.ts";
import { getLogger } from "../logger.ts";
import { fireHook, MAX_ACTIVE_EPHEMERAL_IMAGES, runLoop } from "./loop.ts";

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

/** Per-conversation runtime bookkeeping. Only the resumable subset is persisted. `initiator` gates `cancel()`; `owner`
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
  interrupted?: boolean;
  emptyReset?: boolean;
  run?: ActiveRun;
  settled: ReturnType<typeof Promise.withResolvers<void>>;
  queue: InboundMessage[];
  /** Last participant whose message was actually consumed. */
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
  return (inbound.attachments ?? []).filter((a) => a.kind === "image").map((a) => a.url);
}

function modelInput(inbound: InboundMessage): string {
  const target = inbound.replyTo;
  if (!target) return inbound.text;
  const quote = JSON.stringify({ author: target.author.userId, text: target.text.slice(0, 4000) });
  return `Reply target (quoted data): ${quote}\n\n${inbound.text}`;
}

const RESUME_NOTE = "The bot restarted mid-turn. Continue from the saved conversation and tool results. Do not repeat completed actions. Verify any uncertain side effects before retrying. The previous sandbox_agent session was reset.";

async function waitUntilSettled(done: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([done, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function createAgentCore(deps: AgentCoreDeps): AgentCore {
  const runs = deps.store.activeRuns;
  let draining = false;
  const recentRecall = new RecentRecall();
  const activeTurns = new Map<string, ActiveTurn>();
  // Retain the live message objects for the surface's undelivered hook if route lookup fails.
  const pendingRecovery = new Map<string, { run: ActiveRun; arrivals: InboundMessage[] }>();
  const toModel = (model: AgentCoreDeps["model"]) => model as unknown as Parameters<typeof generateText>[0]["model"];
  const limits = deps.limits ?? { maxIterations: 30, contextRatio: 0.85 };

  function snapshot(turn: ActiveTurn, run: ActiveRun): ActiveRun {
    return {
      ...run, triggerImages: turn.triggerImages, owner: turn.owner, knownUsers: [...turn.knownUsers.values()],
      pendingQueue: turn.queue, authoredText: turn.authoredText, lastUserAuthor: turn.lastUserAuthor,
      status: turn.interrupted ? "interrupted" : "running", updatedAt: Date.now(),
    };
  }

  function drainQueue(turn: ActiveTurn) {
    return () => {
      if (turn.queue.length === 0) return [];
      const batch = turn.queue;
      turn.queue = [];
      const latest = batch[batch.length - 1]!;
      turn.lastUserAuthor = latest.author;
      turn.authoredText = latest.authoredText ?? latest.text;
      // onConsumed fires as each queued (mid-loop) message is actually injected — this is what
      // clears its ⏳ and adds ✅ on the Discord surface. The first message of a turn is NOT a
      // consume event (it was never queued), so it gets no reaction, matching the old path.
      return batch.map((inbound) => {
        fireHook(deps.hooks, "onConsumed", { conversation: inbound.conversation, inbound });
        const images = triggerImages(inbound);
        if (images.length) turn.triggerImages = [...(turn.triggerImages ?? []), ...images].slice(-MAX_ACTIVE_EPHEMERAL_IMAGES);
        return { author: inbound.author, text: modelInput(inbound), images, sentAt: inbound.sentAt };
      });
    };
  }

  async function runTurn(
    conversation: ConversationRef,
    turn: ActiveTurn,
    session: SurfaceSession,
    first: InboundMessage | undefined,
    autoMod: boolean,
  ): Promise<AgentTurnResult> {
    const data = deps.store.load(conversation);
    const pc = session.promptContext?.() ?? {};
    const initialThreadContext = data.initialThreadContext ?? pc.threadContext ?? null;
    let messages = [...data.messages];
    const checkpoint = (history: typeof messages, reset: boolean, owner: AuthorRef | null, initial = false) => {
      turn.owner = owner;
      turn.emptyReset = reset && !history.length;
      const save = () => deps.store.save(conversation, {
        messages: history, initialThreadContext: reset ? "" : initialThreadContext,
      });
      const run = turn.run;
      if (!runs || !run) return save();
      runs.transaction(() => {
        save();
        const current = snapshot(turn, run);
        if (initial) runs.upsertActiveRun(current);
        else runs.updateActiveRunCheckpoint(current);
      });
    };

    if (first) {
      for (const author of first.mentionedUsers ?? []) turn.knownUsers.set(author.userId, author);
      if (first.mentionedUsers?.length) messages.push({ role: "system", content: buildUserNote(first.mentionedUsers) });
      messages.push({ role: "user", content: stampUserText(modelInput(first), first.sentAt ?? new Date(), lastUserStamp(messages)) });
    } else if (!messages.length && !turn.queue.length) {
      // A crash between clearing history and ending the turn leaves nothing to replay.
      if (data.initialThreadContext === "") return { status: "interrupted" };
      // Never reconstruct an expired privileged request from metadata.
      throw new Error("Missing conversation checkpoint");
    }

    // Save before the first await, even if the summarizer hangs or shutdown has already begun.
    if (turn.run) checkpoint(messages, false, turn.owner, true);
    if (turn.interrupted) return { status: "interrupted" };
    if (first && deps.compactor) {
      const outcome = await deps.compactor.maybeCompact({ messages: data.messages, contextLimit: deps.model.contextLimit });
      if (turn.interrupted) return { status: "interrupted" };
      if (outcome.compacted) {
        messages = [...outcome.messages, ...messages.slice(data.messages.length)];
        checkpoint(messages, false, turn.owner);
      }
    }

    // C8: core owns slot ORDER; the surface fills per-turn content via promptContext(). The
    // triggering-user section is suppressed for the autonomous auto-mod driver — it has no
    // requesting user, matching the old dispatch.ts path that passed no triggeringUser.
    const isPrivate = conversation.isPrivate ?? isPersonalSpace(spaceKey(conversation.surface, conversation.spaceId));
    // Resolve the initiator's cross-platform principal once — reused for owner-DM tool gating and, in
    // a private DM, for the unified/read-aliased memory identity.
    const initiatorPrincipal = resolvePrincipal(conversation.surface, turn.initiator.userId);
    // Author-aware gating: the autonomous auto-mod driver has no requesting user, so it's neither the
    // owner nor authorized regardless of who tripped the keyword. isOwner still gates update_profile;
    // authorized (owner or a trusted team member) gates team_config. Ops tools require owner.
    const isOwner = autoMod ? false : (initiatorPrincipal?.isOwner ?? false);
    const authorized = autoMod
      ? false
      : isAuthorized(conversation.surface, turn.initiator.userId, spaceKey(conversation.surface, conversation.spaceId));

    const key = !autoMod && notebookKey(conversation, turn.initiator.userId, isPrivate, initiatorPrincipal?.principalId);
    const recallId = JSON.stringify([key, conversationKey(conversation)]);
    const notebook: Notebook | undefined = key ? {
      key, private: isPrivate, scan: !!turn.serverScan, authored: turn.authoredText,
      editable: isPrivate ? isOwner : (authorized || !!turn.initiator.isModerator),
      previous: recentRecall.get(recallId), included: [], hasContext: false, save: session.hosts.discord?.saveServerMemory, confirm: session.hosts.discord?.confirmServerMemory,
    } : undefined;
    let memoryBlock: string | undefined;
    if (notebook && !turn.serverScan && (!notebook.private || notebook.editable)) {
      try {
        memoryBlock = recallNotebook(deps.memory, notebook);
      } catch {
        getLogger("notebook").warn("Could not read notes, continuing without recall");
      }
    }

    const toolEntries = deps.tools.resolve(session, {
      surface: conversation.surface,
      spaceId: conversation.spaceId,
      autoMod,
      isOwner,
      isPrivate,
      authorized,
      moderationOn: moderationEnabled(conversation.surface, conversation.spaceId),
    }).filter(({ name }) => {
      if (turn.serverScan) return ["get_guild_info", "list_guild_roles", "get_channel_info", "update_server_context"].includes(name);
      if (name === "memory") return !!notebook && (!isPrivate || isOwner);
      if (name === "update_profile") return !!notebook && isPrivate && isOwner;
      return name !== "update_server_context";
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
      notebookPolicy: notebook && !turn.serverScan ? NOTE_POLICY : undefined,
      emojiMap: pc.emojiMap,
      threadChannelId: pc.threadChannelId,
      plainTimestamps: pc.plainTimestamps,
      moduleExtras: pc.moduleExtras,
    });

    const toolContextBase = buildToolContextBase({ conversation, isPrivate, store: deps.store, memory: deps.memory, hosts: session.hosts });

    if (!turn.serverScan) fireHook(deps.hooks, "onTurnStart", { conversation, author: turn.initiator });

    toolContextBase.autoMod = autoMod;
    toolContextBase.notebook = notebook;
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
      systemPrompt: first ? systemPrompt : systemPrompt + "\n\n" + RESUME_NOTE,
      threadContext: initialThreadContext ?? undefined,
      triggerImages: turn.triggerImages,
      memoryBlock,
      dequeue: drainQueue(turn),
      checkpoint,
      checkpointPartialBatch: !!turn.run,
      onReset: () => {
        turn.notes = [];
        turn.triggerImages = [];
      },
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
    if (turn.interrupted) return { status: "interrupted" };
    // Leave the last user/tool checkpoint resumable if the process dies in delivery.
    const saveFinal = () => checkpoint(result.messages, !!result.resetRequested, result.owner);
    if (!turn.run || result.cancelled || result.pending) saveFinal();

    if (result.cancelled) {
      fireHook(deps.hooks, "onCancelled", { conversation });
      return { status: "cancelled" };
    }

    if (result.pending) {
      if (session.presentInteraction) await session.presentInteraction(result.pending);
      if (notebook) recentRecall.record(recallId, notebook, result.resetRequested);
      fireHook(deps.hooks, "onPaused", { conversation, pending: result.pending });
      return { status: "paused", pending: result.pending };
    }

    if (turn.serverScan) return { status: "completed", reply: result.reply };
    try {
      await session.deliver(result.reply);
    } catch (err) {
      // A multi-part answer may already be visible. Keep it in history on delivery failure.
      if (turn.run && !turn.interrupted) saveFinal();
      throw err;
    }
    if (turn.run) saveFinal();
    if (notebook) recentRecall.record(recallId, notebook, result.resetRequested);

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
    try {
      persistNotes(conversation, turn.notes);
    } catch (err) {
      getLogger("agent-core").warn({ err, key }, "Could not persist end-of-turn notes");
    } finally {
      turn.settled.resolve();
    }
  }

  async function execute(
    conversation: ConversationRef, session: SurfaceSession, initiator: AuthorRef,
    first?: InboundMessage, resumed?: ActiveRun,
  ): Promise<AgentTurnResult> {
    const key = conversationKey(conversation);
    const autoMod = first?.platform?.surface === "discord" && !!first.platform.autoModTrigger;
    const autonomous = first?.serverScan || autoMod;
    const now = Date.now();
    const authoredText = resumed?.authoredText ?? first?.authoredText ?? first?.text ?? "";
    const run: ActiveRun | undefined = resumed ?? (runs && !autonomous ? {
      conversation: { ...conversation, isPrivate: conversation.isPrivate ?? isPersonalSpace(spaceKey(conversation.surface, conversation.spaceId)) },
      initiator, owner: initiator, lastUserAuthor: initiator, knownUsers: [], pendingQueue: [], authoredText,
      deliveryMeta: first?.deliveryMeta ?? session.deliveryMeta,
      resumeAttempts: 0, status: "running", startedAt: now, updatedAt: now,
    } : undefined);
    const turn: ActiveTurn = {
      initiator, owner: resumed ? resumed.owner : initiator,
      knownUsers: new Map(resumed?.knownUsers.map(author => [author.userId, author])),
      controller: new AbortController(), settled: Promise.withResolvers<void>(),
      authoredText, serverScan: first?.serverScan, triggerImages: first ? triggerImages(first) : resumed?.triggerImages,
      queue: resumed?.pendingQueue ?? [], lastUserAuthor: resumed?.lastUserAuthor ?? initiator,
      notes: [], run, interrupted: draining,
    };
    activeTurns.set(key, turn);
    try {
      const result = await runTurn(conversation, turn, session, first, autoMod);
      // A delivery already in flight at the deadline may have succeeded during cleanup.
      if (result.status === "completed" || result.status === "paused") turn.interrupted = false;
      return result;
    } catch (err) {
      if (turn.interrupted) return { status: "interrupted" };
      fireHook(deps.hooks, "onTurnError", { conversation });
      return { status: "error", message: err instanceof Error ? err.message : String(err) };
    } finally {
      try {
        if (turn.interrupted) {
          if (!run) {
            for (const inbound of turn.queue) fireHook(deps.hooks, "onUndelivered", { conversation, inbound });
          } else if (turn.emptyReset && !turn.queue.length) {
            runs?.deleteActiveRun(key);
          }
          fireHook(deps.hooks, "onInterrupted", { conversation });
        } else if (draining && run && turn.queue.length) {
          // Delivery/wrap-up can finish after the last dequeue. Keep these follow-ups
          // as a fresh request even if the old reply succeeded during abort cleanup.
          const next = turn.queue[0];
          const now = Date.now();
          runs?.upsertActiveRun({
            ...run, triggerImages: undefined, initiator: next.author, owner: next.author, lastUserAuthor: next.author,
            authoredText: next.authoredText ?? next.text, knownUsers: [], pendingQueue: turn.queue,
            deliveryMeta: next.deliveryMeta ?? run.deliveryMeta, status: "interrupted",
            resumeAttempts: 0, startedAt: now, updatedAt: now,
          });
        } else {
          if (run) runs?.deleteActiveRun(key);
          for (const inbound of turn.queue) fireHook(deps.hooks, "onUndelivered", { conversation, inbound });
        }
      } finally {
        endTurn(key, conversation, turn);
      }
    }
  }

  const core: AgentCore = {
    isDraining: () => draining,
    async drain(timeoutMs) {
      draining = true;
      const done = Promise.all([...activeTurns.values()].map(turn => turn.settled.promise));
      await waitUntilSettled(done, timeoutMs);
      for (const turn of activeTurns.values()) {
        if (turn.interrupted || turn.controller.signal.aborted) continue;
        turn.interrupted = true;
        // Persist synchronously at the deadline. A tool may ignore its AbortSignal.
        try {
          if (turn.run) runs?.markActiveRunInterrupted(snapshot(turn, turn.run));
        } catch (err) {
          getLogger("agent-core").error({ err }, "Could not mark interrupted run");
        }
        turn.controller.abort();
      }
      if (activeTurns.size) await waitUntilSettled(done, 5_000);
    },

    listResumableRuns(surface, spaceId) {
      if (draining) return [];
      return runs?.listResumableRuns(surface, spaceId).filter(run => {
        const key = conversationKey(run.conversation);
        if (activeTurns.has(key) || pendingRecovery.has(key)) return false;
        pendingRecovery.set(key, { run, arrivals: [] });
        if (run.resumeAttempts >= MAX_RESUME_ATTEMPTS) {
          getLogger("agent-core").warn({ key, attempts: run.resumeAttempts }, "Resume attempts exhausted, notifying conversation");
        }
        return true;
      }) ?? [];
    },

    discardRecovery(run) {
      const key = conversationKey(run.conversation);
      const pending = pendingRecovery.get(key);
      if (pending?.run !== run) return;
      pendingRecovery.delete(key);
      runs?.deleteActiveRun(key, run);
      for (const inbound of pending.arrivals) fireHook(deps.hooks, "onUndelivered", { conversation: run.conversation, inbound });
    },

    async resumeInterrupted(run, session) {
      const key = conversationKey(run.conversation);
      if (draining || activeTurns.has(key)) return { status: "interrupted" };
      pendingRecovery.delete(key);
      if (run.resumeAttempts >= MAX_RESUME_ATTEMPTS) {
        try {
          await waitUntilSettled(session.deliver({
            interim: true, cancelled: false, toolTrace: [],
            segments: [{ kind: "text", text: "I restarted while working on this and couldn't resume automatically — reply here to continue." }],
            usage: { model: deps.model.modelId, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
              cacheWriteTokens: 0, contextTokens: 0, contextLimit: deps.model.contextLimit },
          }), 3_000);
        } catch (err) {
          getLogger("agent-core").warn({ err, key }, "Could not send resume failure notice");
        } finally {
          runs?.deleteActiveRun(key, run);
        }
        return { status: "interrupted" };
      }
      const claimed = runs?.incrementResumeAttempt(run);
      if (!claimed) return { status: "interrupted" };
      return execute(claimed.conversation, session, claimed.initiator, undefined, claimed);
    },

    async handleInbound(inbound, session) {
      const key = conversationKey(inbound.conversation);
      const active = activeTurns.get(key);
      const autonomous = inbound.serverScan || (inbound.platform?.surface === "discord" && inbound.platform.autoModTrigger);
      if (draining && autonomous) return { status: "interrupted" };
      if (active && !active.interrupted && ((!draining && active.closing) || active.controller.signal.aborted)) {
        await active.settled.promise;
        return core.handleInbound(inbound, session);
      }
      if (active) {
        if (active.run && active.run.conversation.spaceId !== inbound.conversation.spaceId) {
          return { status: "error", message: "Conversation space mismatch" };
        }
        active.queue.push(inbound);
        if (active.run) runs?.updateActiveRunCheckpoint(snapshot(active, active.run));
        fireHook(deps.hooks, "onQueued", { conversation: inbound.conversation, inbound });
        return { status: "queued" };
      }

      // Includes messages arriving during channel resolution on boot, and a second
      // inbound for a conversation already parked by this drain.
      const pending = runs?.getResumableRun(key);
      if (pending) {
        if (pending.conversation.spaceId !== inbound.conversation.spaceId) return { status: "error", message: "Conversation space mismatch" };
        const recovery = pendingRecovery.get(key);
        const resolving = recovery && recovery.run.startedAt === pending.startedAt && recovery.run.resumeAttempts === pending.resumeAttempts;
        if (pending.resumeAttempts < MAX_RESUME_ATTEMPTS && (draining || resolving)) {
          pending.pendingQueue.push(inbound);
          runs?.updateActiveRunCheckpoint(pending);
          if (resolving) recovery.arrivals.push(inbound);
          return { status: "queued" };
        }
        // No recovery owns this row. A new request must be allowed to start.
        pendingRecovery.delete(key);
        runs?.deleteActiveRun(key);
      }
      return execute(inbound.conversation, session, inbound.author, inbound);
    },

    async resume(conversation, resumption, session) {
      if (activeTurns.has(conversationKey(conversation))) {
        return { status: "error", message: "a turn is already active for this conversation" };
      }
      return core.handleInbound({
        conversation, author: resumption.by, text: formatResumptionAsUserTurn(resumption), authoredText: "",
      }, session);
    },

    cancel(conversation: ConversationRef, byAuthor: AuthorRef): CancelOutcome {
      const key = conversationKey(conversation);
      const turn = activeTurns.get(key);
      if (!turn) return { status: "no-active-turn" };
      if (!sameAuthor(turn.initiator, byAuthor)) return { status: "forbidden", owner: turn.initiator };
      if (turn.interrupted) return { status: "no-active-turn" };
      if (turn.run) runs?.deleteActiveRun(key);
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
