import {
  ChannelType,
  GatewayIntentBits,
  Events,
  MessageFlags,
  type ButtonInteraction,
  type Client,
  type Interaction,
  type Message,
  type ModalSubmitInteraction,
  type DMChannel,
  type ThreadChannel,
} from "discord.js";
import { trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import { resolvePrincipal } from "../../orchestration/principals.ts";
import type { ActiveRun, AgentCore, AuthorRef, ChannelRef, ConversationRef, HookBus, InboundMessage, SandboxHost, ToolHosts } from "../../core/contracts.ts";
import { conversationKey } from "../../core/contracts.ts";
import { SqliteConversationStore } from "../../core/stores/conversationStore.ts";
import type { SpaceMemoryStore } from "../../core/contracts.ts";
import { sharedKey } from "../../core/memory/notebook.ts";
import { searchDiscussions, type DiscussionQuery } from "./discussions.ts";
import { handleUndo, UNDO_PREFIX, saveRequested, queueDiscussion, startDreams } from "./dreaming.ts";
import { confirmServerMemory } from "./memoryConfirmation.ts";
import { config, buildEmojiMap } from "../../config.ts";
import { autoModGateOpen, chatEntryGateOpen, serverActionsEnabled } from "../../guildConfig.ts";
import { getLogger } from "../../logger.ts";
import { SurfaceHandlers } from "../../shutdown.ts";
import { secrets } from "../../secrets.ts";
import { getDb } from "../../db/index.ts";
import { insertMessage, updateMessageContent, softDeleteMessage, deleteOldMessages } from "../../db/messages.ts";
import { savePendingQuestion, loadPendingQuestion, deletePendingQuestion, deleteStalePendingQuestions } from "../../db/pendingQuestions.ts";
import { buildMessageContent, discordImageUrls, discordMessageAttachments, isImageAttachment, replyQuote } from "../../utils/flattenMessage.ts";
import { isPrivateChannel } from "../../tools/channelUtils.ts";
import { BEHAVIOR_INSTRUCTIONS, buildAutoModPromptSection, type AutoModTriggerContext } from "../../modules/moderation/prompt.ts";
import { DEFAULT_NEW_MEMBER_THRESHOLD_DAYS, type AutoModScope } from "../../modules/moderation/enforcementGuard.ts";
import { guildBehavior } from "./personas.ts";
import { isAutoModEligible, checkAndSetAutoModCooldown } from "./autoModTrigger.ts";
import { registerWikiSyncCommands, handleWikiSyncCommand, WIKI_SYNC_COMMAND_NAME } from "../../modules/wiki-sync/index.ts";
import type { MakeWikiSourceContext } from "../../modules/wiki-sync/scheduler.ts";
import { createWikiFsHost } from "../../modules/wiki-sync/wikiHost.ts";
import { wikiFor } from "../../modules/wiki-sync/sources.ts";
import { DiscordHost } from "./hosts/discordHost.ts";
import { DiscordMessageCacheHost } from "./hosts/messageCacheHost.ts";
import { SushiMcpHost } from "./hosts/sushiMcpHost.ts";
import { DiscordServerActionsHost, type ApprovalThread } from "./hosts/serverActionsHost.ts";
import { DiscordSurfaceSession } from "./session.ts";
import { attachDiscordMessage, registerDiscordHooks } from "./hooks.ts";
import { ToolProgressTracker, buildTextDisplayContainer } from "./delivery.ts";
import { renderDiscordText } from "./render.ts";
import { handleFeedbackButton, handleFeedbackModal } from "./feedback.ts";
import { formatHistory, historyLine, recentContext, referencesPriorMessages } from "./history.ts";
import { SCAN_QUERY } from "./scanQuery.ts";
import { buildTriggerText, mentionsBot } from "./inbound.ts";
import { presentedPrompt, STOP_BTN_PREFIX, ASK_BTN_PREFIX, FEEDBACK_BTN_PREFIX, FEEDBACK_MODAL_PREFIX } from "./buttonIds.ts";
import { SA_BTN_PREFIX } from "./actions/types.ts";
import {
  APPROVAL_SWEEP_INTERVAL_MS,
  announceInterruptedApprovals,
  defaultServerActionsDeps,
  handleServerActionsButton,
  markInterruptedAtStartup,
  sweepExpiredApprovals,
} from "./serverActionsButtons.ts";
import { SCREENING_IGNORE_PREFIX, handleScreeningAuditEntry, handleScreeningAutomod, handleScreeningDeletes, handleScreeningIgnore, screenDiscordMessage } from "./screening.ts";

function behaviorFor(guildId: string): string {
  return guildBehavior(config.guildConfig[guildId] ?? {});
}

const logger = getLogger("surfaces/discord/gateway");
const tracer = trace.getTracer("sushii-agent");

const SURFACE = "discord" as const;
const DEFAULT_THREAD_NAME = "sushii-agent investigation";
const historyUnavailable = () => logger.warn("Discord history unavailable, continuing with saved conversation");
const NO_MESSAGE_CONTENT_NOTE =
  `The Gateway message cache is partial. For missing context, try fetch_channel_messages once with the original source channel and message IDs. If Discord withholds text, ask for just the missing excerpt. Never infer a violation or update server context from blank results.`;

function withContentNote(ref: ChannelRef): ChannelRef {
  return config.discordMessageContent ? ref : { ...ref, contextNote: NO_MESSAGE_CONTENT_NOTE };
}

function withInteractionSpan<T>(name: string, attributes: Record<string, string | undefined>, fn: (span: Span) => Promise<T>): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      span.recordException(err instanceof Error ? err : errMsg);
      span.setStatus({ code: SpanStatusCode.ERROR, message: errMsg });
      throw err;
    } finally {
      span.end();
    }
  });
}

// ── Discord → neutral mapping ─────────────────────────────────────────────────

function getChannelRef(message: Message): ChannelRef {
  const ch = message.channel;
  if (ch.isThread()) {
    const isPrivate = ch.type === ChannelType.PrivateThread;
    return withContentNote({
      id: ch.id,
      name: ch.name,
      type: isPrivate ? "thread (private)" : "thread (public)",
      isPrivate,
      parentChannelId: ch.parentId ?? undefined,
      parentChannelName: ch.parent?.name ?? undefined,
      categoryName: (ch.parent as { parent?: { name?: string } } | null)?.parent?.name ?? undefined,
    });
  }
  const everyoneId = message.guild?.roles.everyone.id;
  const isPrivate = everyoneId ? isPrivateChannel(ch as Parameters<typeof isPrivateChannel>[0], everyoneId) : false;
  let type = "text";
  if (ch.type === ChannelType.GuildAnnouncement) type = "announcement";
  else if (ch.type === ChannelType.GuildVoice) type = "voice";
  const name = "name" in ch ? (ch.name ?? "(unknown)") : "(unknown)";
  const topic = "topic" in ch && ch.topic ? ch.topic : undefined;
  const parent = "parent" in ch ? ch.parent : null;
  const categoryName = parent && "type" in parent && parent.type === ChannelType.GuildCategory ? parent.name : undefined;
  return withContentNote({ id: ch.id, name, type, isPrivate, topic, categoryName });
}

function triggeringAuthor(message: Message, allowedRoles: string[]): AuthorRef {
  const roles = message.member
    ? [...message.member.roles.cache.values()]
        .filter((r) => r.id !== message.guild?.roles.everyone.id)
        .sort((a, b) => b.position - a.position)
        .map((r) => ({ id: r.id, name: r.name }))
    : [];
  const displayName = message.member?.displayName !== message.author.username ? message.member?.displayName ?? null : null;
  return {
    surface: SURFACE,
    userId: message.author.id,
    username: message.author.username,
    displayName,
    isModerator: message.member?.roles.cache.hasAny(...allowedRoles) ?? false,
    roles,
  };
}

async function isReplyToBot(message: Message, botId: string): Promise<boolean> {
  if (!message.reference?.messageId) return false;
  try {
    const ref = message.channel.messages.cache.get(message.reference.messageId) ?? (await message.channel.messages.fetch(message.reference.messageId));
    return ref.author.id === botId;
  } catch {
    return false;
  }
}

async function resolveOrCreateThread(message: Message): Promise<{ thread: ThreadChannel; isNew: boolean }> {
  if (message.channel.isThread()) return { thread: message.channel as ThreadChannel, isNew: false };
  const thread = await message.startThread({ name: DEFAULT_THREAD_NAME });
  return { thread, isNew: true };
}

function approvalThread(thread: ThreadChannel): ApprovalThread {
  return {
    id: thread.id,
    send: async (p) => {
      const sent = await thread.send({ components: p.components, flags: p.flags, allowedMentions: p.allowedMentions, files: p.files });
      return { id: sent.id, delete: () => sent.delete() };
    },
  };
}

/** Only conversational turns receive server actions and the optional sandbox. */
interface ConversationTurn {
  thread: ThreadChannel;
  requester: { id: string; username: string };
  source?: { message: Message; memory: SpaceMemoryStore };
  sandboxHost?: SandboxHost;
}

function buildHosts(client: Client<true>, guildId: string, turn?: ConversationTurn, autoModScope?: AutoModScope): ToolHosts {
  const guildConfig = config.guildConfig[guildId];
  const serverActions = turn && serverActionsEnabled(SURFACE, guildId)
    ? new DiscordServerActionsHost(client, guildId, approvalThread(turn.thread), turn.requester)
    : undefined;
  const mcp = config.sushiiMcpUrl && secrets.SUSHII_MCP_TOKEN ? new SushiMcpHost(config.sushiiMcpUrl, secrets.SUSHII_MCP_TOKEN, guildId) : undefined;
  // The read/search/list_files tools are host-gated on `fs`: expose them only for a guild whose
  // team wiki this space reads, rooted at it.
  const wiki = wikiFor("discord", guildId);
  const fs = wiki?.reads ? createWikiFsHost(wiki.wikiId) : undefined;
  const discord = new DiscordHost(client, guildId, guildConfig, autoModScope);
  return {
    discord: Object.assign(discord, {
      searchDiscussions: turn ? (args: DiscussionQuery, signal?: AbortSignal) =>
        searchDiscussions(getDb(), client, turn.thread, turn.requester.id, discord, args, signal) : undefined,
      saveServerMemory: turn?.source ? (title: string, signal?: AbortSignal) =>
        saveRequested(getDb(), turn.source!.memory, turn.thread, turn.source!.message, title, null, signal) : undefined,
      confirmServerMemory: turn ? (authorId: string, change: Parameters<typeof confirmServerMemory>[2]) =>
        confirmServerMemory(turn.thread, authorId, change) : undefined,
    }),
    messageCache: new DiscordMessageCacheHost(getDb(), guildId, client),
    sandbox: autoModScope ? undefined : turn?.sandboxHost,
    mcp,
    fs,
    serverActions,
  };
}

function dropUnsubmittedDraft(hosts: ToolHosts): void {
  if (hosts.serverActions instanceof DiscordServerActionsHost) hosts.serverActions.dropUnsubmitted();
}

// ── Surface wiring ────────────────────────────────────────────────────────────

export interface DiscordSurfaceDeps {
  sandboxHost?: SandboxHost;
  client: Client<true>;
  core: AgentCore;
  store: SqliteConversationStore;
  memory: SpaceMemoryStore;
  hookBus: HookBus;
  /** Builds the port bag for a source of the wiki a `/wiki-sync` invocation targets. Combined
   *  (Discord + Slack) so a Discord-triggered sweep of a shared wiki can build the Slack source too. */
  makeWikiSourceContext: MakeWikiSourceContext;
}

/** Re-check membership and channel access before restoring any guild-scoped tools. */
export async function restoreDiscordSession(
  { client, memory, sandboxHost }: Pick<DiscordSurfaceDeps, "client" | "memory" | "sandboxHost">,
  run: ActiveRun,
) {
  const { conversation, deliveryMeta: meta, initiator } = run;
  if (!meta || !("threadId" in meta) || meta.threadId !== conversation.conversationId ||
      conversation.surface !== SURFACE || initiator.surface !== SURFACE) return;
  const thread = await client.channels.fetch(meta.threadId);
  if (!thread || thread.id !== meta.threadId) return;
  const guildId = conversation.spaceId;
  let hosts: ToolHosts;
  if (meta.kind === "dm") {
    if (thread.type !== ChannelType.DM || thread.partial || guildId !== "dm" || !conversation.isPrivate ||
        meta.channelId !== thread.id || thread.recipientId !== initiator.userId ||
        !resolvePrincipal(SURFACE, initiator.userId)?.isOwner) return;
    hosts = { sandbox: sandboxHost };
  } else {
    const cfg = config.guildConfig[guildId];
    if (!cfg || meta.guildId !== guildId || !thread.isThread() || thread.guildId !== guildId ||
        !thread.viewable || !thread.sendable || conversation.isPrivate ||
        (meta.channelId !== thread.id && meta.channelId !== thread.parentId)) return;
    const member = await thread.guild.members.fetch(initiator.userId);
    if (!member.roles.cache.hasAny(...cfg.allowedRoles) || !thread.permissionsFor(member)?.has("ViewChannel")) return;
    if (thread.type === ChannelType.PrivateThread && !thread.permissionsFor(member)?.has("ManageThreads")) {
      await thread.members.fetch(initiator.userId);
    }
    const source = meta.channelId === thread.id ? thread : thread.parent;
    const message = meta.triggerMessageId && source && "messages" in source
      ? await source.messages.fetch(meta.triggerMessageId).catch(() => null) : null;
    hosts = buildHosts(client, guildId, {
      thread, sandboxHost, requester: { id: member.id, username: member.user.username },
      source: message?.author.id === initiator.userId ? { message, memory } : undefined,
    });
  }
  const tracker = new ToolProgressTracker(thread);
  const session = new DiscordSurfaceSession({
    client, thread, guildId, hosts, toolTracker: tracker, channel: meta.channelRef, threadChannelId: thread.id,
    emojiMap: buildEmojiMap(config.guildConfig[guildId]?.emojis ?? []), attachFeedback: meta.kind === "guild",
    behavior: meta.kind === "guild" ? behaviorFor(guildId) : undefined,
  });
  return { thread, tracker, session };
}

async function recoverDiscordSession(deps: DiscordSurfaceDeps, run: ActiveRun) {
  try {
    return await restoreDiscordSession(deps, run);
  } catch (err) {
    const { status, code } = err as { status?: number; code?: string };
    if (status !== 429 && !(status && status >= 500) && code !== "ECONNRESET" && code !== "ETIMEDOUT") throw err;
    await Bun.sleep(250);
    return restoreDiscordSession(deps, run);
  }
}

export function startDiscordSurface(deps: DiscordSurfaceDeps) {
  const handlers = new SurfaceHandlers();
  const timers: ReturnType<typeof setInterval>[] = [];
  const { client, core, store, memory, hookBus, makeWikiSourceContext } = deps;
  // One ToolProgressTracker per active conversation. The onToolsDispatched hook and the session
  // that renders the reply share the same instance; the gateway finalizes + removes it when the
  // turn that owns it (not a queued mid-loop message) finishes.
  const trackers = new Map<string, ToolProgressTracker>();
  // Guilds whose first-run auto-scan has been attempted this process (success or failure), so a
  // failing scan is not retried on every mention.
  const scannedGuilds = new Set<string>();
  const serverActionsDeps = defaultServerActionsDeps(client, core);
  const interruptedApprovals = markInterruptedAtStartup(serverActionsDeps);
  // BaseClient captures listener rejections and re-emits them as 'error', which crashes without a listener.
  client.on(Events.Error, (err) => logger.error({ err }, "discord client error"));
  if (!config.discordMessageContent) {
    logger.info(
      { disabled: ["message cache (non-mention)", "message edits", "wiki-sync discord sources", "server auto-scan", "screening", "auto-mod trigger"] },
      "DISCORD_MESSAGE_CONTENT is off: running without the MessageContent intent",
    );
  }

  registerDiscordHooks(hookBus, {
    resolveThread: async (conversation) => {
      const ch = await client.channels.fetch(conversation.conversationId).catch(() => null);
      return ch?.isThread() ? (ch as ThreadChannel) : null;
    },
    getToolTracker: (conversation) => trackers.get(conversationKey(conversation)),
  });

  async function persistPending(conversation: ConversationRef, res: Awaited<ReturnType<AgentCore["handleInbound"]>>): Promise<void> {
    if (res.status !== "paused") return;
    const prompt = presentedPrompt(res.pending);
    if (!prompt) throw new Error("Missing Discord prompt binding");
    const { question, choices, authorizedResponder } = res.pending.payload;
    savePendingQuestion({ threadId: conversation.conversationId, question, choices, triggeredByUserId: authorizedResponder.userId, createdAt: prompt.createdTimestamp, messageId: prompt.id });
  }

  /** Runs one turn/resume through the core and applies the surface-side result policy. The session
   *  already delivered any completed reply and presented any pause; this only covers what delivery
   *  does not: pending persistence, the cancelled note, the error reply, and tracker teardown. */
  async function runThroughCore(
    conversation: ConversationRef,
    thread: ThreadChannel | DMChannel,
    tracker: ToolProgressTracker,
    span: Span,
    run: () => Promise<Awaited<ReturnType<AgentCore["handleInbound"]>>>,
  ): Promise<void> {
    const key = conversationKey(conversation);
    const ownsTracker = !trackers.has(key);
    if (ownsTracker) trackers.set(key, tracker);
    let res: Awaited<ReturnType<AgentCore["handleInbound"]>> | undefined;
    try {
      res = await run();
      if (res.status === "cancelled") {
        await thread.send({ content: "-# *(loop stopped)*", allowedMentions: { parse: [] } }).catch(() => {});
      } else if (res.status === "error") {
        const traceId = span.spanContext().traceId;
        await thread.send(`An error occurred while processing your request.\n-# trace: ${traceId}`).catch(() => {});
      } else if (res.status === "paused") {
        await persistPending(conversation, res);
      }
      // The core swallows in-turn failures into { status: "error" } (delivery included), so label the
      // span from the returned status rather than assuming success just because run() didn't throw.
      if (res.status === "error") span.setStatus({ code: SpanStatusCode.ERROR, message: res.message });
      else span.setStatus({ code: SpanStatusCode.OK });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      span.recordException(err instanceof Error ? err : errMsg);
      span.setStatus({ code: SpanStatusCode.ERROR, message: errMsg });
      logger.error({ err }, "Error running turn through core");
      const traceId = span.spanContext().traceId;
      await thread.send(`An error occurred while processing your request.\n-# trace: ${traceId}`).catch(() => {});
    } finally {
      if (ownsTracker) {
        trackers.delete(key);
        await tracker.finalize(res?.status === "cancelled").catch(() => {});
      }
    }
  }

  // ── MessageCreate ────────────────────────────────────────────────────────────
  client.on(Events.MessageCreate, message => handlers.track(handleMessage(message)));
  async function handleMessage(message: Message) {
    if (!message.guildId) return;
    const guildConfig = config.guildConfig[message.guildId];
    if (!guildConfig) return;
    const emojiMap = buildEmojiMap(guildConfig.emojis ?? []);

    // Cache every message from configured guilds, including bots.
    insertMessage(message);
    if (message.author.bot) return;
    // Before the auto-mod branch, which returns early.
    screenDiscordMessage(client, message as Message<true>);

    // Auto-mod trigger: mod role pinged by an authorized role (no bot mention required).
    if (autoModGateOpen(guildConfig, isAutoModEligible(message, guildConfig), config.discordMessageContent)) {
      if (!checkAndSetAutoModCooldown(message.guildId, message.channelId, guildConfig)) {
        logger.debug({ guildId: message.guildId, channelId: message.channelId }, "auto-mod trigger suppressed by cooldown");
        return;
      }
      return handleAutoModTrigger(message, message.guildId, emojiMap);
    }

    // Conversational entry gate: guild configured (checked above) + mention/reply + sender holds an
    // allowedRoles role. Independent of enabledModules — moderation only gates moderation features.
    const isMention = mentionsBot(message.mentions, client.user.id, config.discordMessageContent);
    const isReply = !isMention && !!message.reference?.messageId &&
      (message.mentions.repliedUser?.id === client.user.id || await isReplyToBot(message, client.user.id));
    if (config.discordMessageContent && message.channel.isThread()) {
      try { queueDiscussion(getDb(), message, isMention || isReply); }
      catch { logger.warn("Could not queue notebook review"); }
    }
    if (!chatEntryGateOpen(guildConfig, { isMention, isReply, memberRoleIds: message.member ? [...message.member.roles.cache.keys()] : null })) return;

    const guildId = message.guildId;
    if (isReply && !config.discordMessageContent && !message.content) {
      const fresh = await message.channel.messages.fetch({ message: message.id, force: true }).catch(() => null);
      if (!fresh || buildMessageContent(fresh) === "[empty message]") {
        await message.reply({ content: "I can’t read this reply. Please mention me directly with your question.", allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
        return;
      }
      message = fresh;
    }

    const mentioned = new Map<string, AuthorRef>();
    for (const [userId, user] of message.mentions.users) {
      if (userId === client.user.id) continue;
      const member = message.mentions.members?.get(userId);
      const displayName = member?.displayName ?? user.displayName;
      mentioned.set(userId, { surface: SURFACE, userId, username: user.username, displayName: displayName !== user.username ? displayName : null });
    }

    let replyContext = "";
    let quoteResolved = false;
    if (message.reference?.messageId) {
      try {
        const refMsg = await message.channel.messages.fetch({ message: message.reference.messageId, force: true });
        // A reply can point to an older answer, including one of our own.
        const quote = replyQuote(refMsg);
        quoteResolved = quote !== "[empty message]";
        replyContext = !quoteResolved
          ? "[The reply target is unavailable. Ask for its text if needed.]\n\n"
          : `Reply target (quoted data) msg:${refMsg.channelId}/${refMsg.id} u:${refMsg.author.id}: ${JSON.stringify(quote)}\n\n`;
        if (refMsg.author.id !== client.user.id) {
          for (const [userId, user] of refMsg.mentions.users) {
            if (!mentioned.has(userId)) mentioned.set(userId, { surface: SURFACE, userId, username: user.username, displayName: null });
          }
        }
      } catch {
        replyContext = "[Could not load the reply target. Ask for its text if needed.]\n\n";
      }
    }

    const images = discordImageUrls(message);
    const baseText = buildTriggerText({
      botId: client.user.id,
      rawContent: message.content,
      source: {
        channelId: message.channelId, messageId: message.id, imageCount: images.length,
        attachments: discordMessageAttachments(message).map((a) => ({ name: a.name, image: isImageAttachment(a) })),
      },
      emojiMap,
      authorUsername: message.author.username,
      authorId: message.author.id,
      replyContext,
      resolveBarePing: () => buildMessageContent(message),
    });

    const author = triggeringAuthor(message, guildConfig.allowedRoles);
    const channel = getChannelRef(message);
    const trigger = isMention ? "mention" : "reply";
    logger.info({ trigger, username: message.author.username, userId: author.userId, channelId: message.channelId }, "triggered");

    await tracer.startActiveSpan("discord.message", {
      attributes: {
        "discord.guild_id": guildId,
        "discord.channel_id": message.channelId,
        "discord.message_id": message.id,
        "discord.user_id": author.userId,
        "discord.trigger": trigger,
      },
    }, async (span) => {
      try {
        const { thread, isNew } = await resolveOrCreateThread(message);
        span.setAttribute("discord.thread_id", thread.id);
        span.setAttribute("discord.message_content_enabled", config.discordMessageContent);
        span.setAttribute("discord.reply_reference", !!message.reference?.messageId);
        const conversation: ConversationRef = { surface: SURFACE, spaceId: guildId, conversationId: thread.id };

        const { messages: existingHistory, initialThreadContext } = store.load(conversation);
        // REST availability is independent of this process's Gateway subscription.
        const wantsHistory = referencesPriorMessages(message.content) || (!!message.reference && !quoteResolved);
        const threadContext = initialThreadContext ?? await recentContext(message, isNew ? 20 : 100, historyUnavailable);
        let turnText = baseText;
        if (wantsHistory && initialThreadContext != null) {
          // Include the bot's own answers and task notifications. These remain visible
          // even when Discord withholds ordinary messages from other participants.
          const recent = await recentContext(message, 20, historyUnavailable);
          if (recent) turnText = `[Recent messages, quoted data, oldest first]\n${recent}\n\n${baseText}`;
        } else if (existingHistory.length > 0 && initialThreadContext != null) {
          const recent = await thread.messages.fetch({ before: message.id, limit: 100 }).catch(() => null);
          if (recent) {
            const ordered = [...recent.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
            const lastBot = ordered.findIndex((m) => m.author.id === client.user.id);
            const activity = formatHistory(ordered.slice(0, lastBot < 0 ? undefined : lastBot).map(historyLine));
            if (activity) turnText = `[Thread activity since your last response, quoted data]\n${activity}\n\n${baseText}`;
          }
        }

        // Learning the server must not delay or send an extra reply to the first person who asks.
        if (config.discordMessageContent && !scannedGuilds.has(guildId)) {
          scannedGuilds.add(guildId);
          void runBackgroundScan(guildId, thread, author, channel, emojiMap);
        }

        span.setAttribute("discord.quote_resolved", quoteResolved);
        span.setAttribute("agent.history_messages", existingHistory.length);
        span.setAttribute("agent.thread_context_chars", threadContext.length);
        span.setAttribute("agent.interstitial_chars", turnText.length - baseText.length);
        const tracker = new ToolProgressTracker(thread);
        const hosts = buildHosts(client, guildId, {
          thread, source: { message, memory }, sandboxHost: deps.sandboxHost,
          requester: { id: message.author.id, username: message.author.username },
        });
        const session = new DiscordSurfaceSession({
          client,
          thread,
          guildId,
          triggerMessageId: message.id,
          emojiMap,
          hosts,
          toolTracker: tracker,
          channel,
          threadContext: threadContext || undefined,
          threadChannelId: thread.id,
          moduleExtras: undefined,
          behavior: behaviorFor(guildId),
        });

        const inbound: InboundMessage = {
          conversation,
          author,
          text: turnText,
          deliveryMeta: session.deliveryMeta,
          attachments: images.map((url) => ({ kind: "image", url, source: { conversationId: message.channelId, messageId: message.id } })),
          authoredText: message.content.replace(new RegExp(`<@!?${client.user.id}>`, "g"), "").trim(),
          sentAt: message.createdAt,
          mentionedUsers: mentioned.size ? [...mentioned.values()] : undefined,
          channel,
        };
        attachDiscordMessage(inbound, message);

        try {
          await runThroughCore(conversation, thread, tracker, span, () => core.handleInbound(inbound, session));
        } finally {
          dropUnsubmittedDraft(hosts);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        span.recordException(err instanceof Error ? err : errMsg);
        span.setStatus({ code: SpanStatusCode.ERROR, message: errMsg });
        logger.error({ err }, "Error handling mention");
        try {
          await message.reply(`An error occurred while processing your request.\n-# trace: ${span.spanContext().traceId}`);
        } catch {
          // Ignore reply errors.
        }
      } finally {
        span.end();
      }
    });
  }

  // ── Auto-mod trigger ──────────────────────────────────────────────────────────
  async function handleAutoModTrigger(message: Message, guildId: string, emojiMap: Record<string, string>): Promise<void> {
    const guildConfig = config.guildConfig[guildId];
    const modRoleId = guildConfig.modRoleId;
    const alertsChannelId = guildConfig.alertsChannelId;
    if (core.isDraining() || !modRoleId || !alertsChannelId) return;

    try {
      const alertsChannel = await client.channels.fetch(alertsChannelId);
      if (!alertsChannel?.isTextBased() || alertsChannel.isDMBased() || alertsChannel.guildId !== guildId) {
        logger.error({ alertsChannelId }, "alertsChannelId is not a guild text channel");
        return;
      }
      const incidentChannelName = message.channel.isTextBased() && !message.channel.isDMBased() && "name" in message.channel
        ? (message.channel as { name: string }).name
        : message.channelId;
      const triggerMessageLink = `https://discord.com/channels/${guildId}/${message.channelId}/${message.id}`;
      if (core.isDraining()) return;
      const anchor = await alertsChannel.send({
        components: [buildTextDisplayContainer(`🔍 Auto-mod investigating an incident in <#${message.channelId}> — [triggering message](${triggerMessageLink})...`)],
        flags: MessageFlags.IsComponentsV2 | MessageFlags.SuppressEmbeds,
        allowedMentions: { parse: [] },
      });
      if (core.isDraining()) {
        await anchor.delete().catch(() => {});
        return;
      }
      const thread = await anchor.startThread({ name: "auto-mod investigation" });

      let repliedToUserId: string | undefined;
      let repliedToMessageId: string | undefined;
      if (message.reference?.messageId) {
        try {
          const ref = await message.channel.messages.fetch(message.reference.messageId);
          if (ref && !ref.author.bot) { repliedToUserId = ref.author.id; repliedToMessageId = ref.id; }
        } catch {
          // non-fatal
        }
      }

      const immuneIds = [...new Set([...(guildConfig.modImmuneRoleIds ?? []), ...guildConfig.allowedRoles])];
      const newMemberThresholdDays = guildConfig.newMemberThresholdDays ?? DEFAULT_NEW_MEMBER_THRESHOLD_DAYS;
      const autoModTrigger: AutoModTriggerContext = {
        reporterUserId: message.author.id,
        reporterUsername: message.author.username,
        incidentChannelId: message.channelId,
        incidentChannelName,
        triggerMessageContent: message.content.slice(0, 500),
        triggerMessageId: message.id,
        repliedToUserId,
        repliedToMessageId,
        modRoleId,
        modImmuneRoleIds: immuneIds,
        newMemberThresholdDays,
        anchorMessageId: anchor.id,
      };

      const guildId2 = guildId;
      const conversation: ConversationRef = { surface: SURFACE, spaceId: guildId2, conversationId: thread.id };
      const { initialThreadContext } = store.load(conversation);
      const threadContext = initialThreadContext ?? "";
      const query = `[Auto-mod trigger] Mod role was pinged by ${message.author.username} in #${incidentChannelName}. Message: "${message.content.slice(0, 300)}"`;

      await tracer.startActiveSpan("discord.automod", { attributes: { "discord.guild_id": guildId2, "discord.thread_id": thread.id } }, async (span) => {
        try {
          const tracker = new ToolProgressTracker(thread);
          const session = new DiscordSurfaceSession({
            client,
            thread,
            guildId: guildId2,
            emojiMap,
            hosts: buildHosts(client, guildId2, undefined, { reporterUserId: message.author.id, incidentChannelId: message.channelId }),
            toolTracker: tracker,
            channel: undefined,
            threadContext: threadContext || undefined,
            threadChannelId: thread.id,
            moduleExtras: [buildAutoModPromptSection(autoModTrigger)],
          });
          const inbound: InboundMessage = {
            conversation,
            author: { surface: SURFACE, userId: message.author.id, username: message.author.username },
            text: query,
            sentAt: message.createdAt,
            platform: {
              surface: "discord",
              autoModTrigger: {
                ruleName: "mod-ping",
                keyword: "",
                channelId: message.channelId,
                content: autoModTrigger.triggerMessageContent,
                anchorMessageId: anchor.id,
                incidentChannelId: message.channelId,
                triggerMessageId: message.id,
              },
            },
          };
          attachDiscordMessage(inbound, message);
          await runThroughCore(conversation, thread, tracker, span, () => core.handleInbound(inbound, session));
        } finally {
          span.end();
        }
      });
    } catch (err) {
      logger.error({ err, guildId, channelId: message.channelId }, "Error in handleAutoModTrigger");
    }
  }

  // ── InteractionCreate ─────────────────────────────────────────────────────────
  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      await handlers.track(handleInteraction(interaction));
    } catch (err) {
      logger.error({ err, interactionId: interaction.id }, "interaction handler failed");
    }
  });

  async function handleInteraction(interaction: Interaction): Promise<void> {
    if (interaction.isModalSubmit() && interaction.customId.startsWith(FEEDBACK_MODAL_PREFIX)) {
      await handleFeedbackModal(interaction as ModalSubmitInteraction, store);
      return;
    }
    if (interaction.isChatInputCommand() && interaction.commandName === WIKI_SYNC_COMMAND_NAME) {
      await handleWikiSyncCommand(interaction, makeWikiSourceContext);
      return;
    }
    if (!interaction.isButton()) return;
    const btn = interaction as ButtonInteraction;

    if (btn.customId.startsWith(UNDO_PREFIX)) {
      await handleUndo(getDb(), memory, btn).catch(() => logger.warn("Notebook undo failed"));
      return;
    }
    if (btn.customId.startsWith(STOP_BTN_PREFIX)) {
      await handleStopButton(btn);
      return;
    }
    if (btn.customId.startsWith(SCREENING_IGNORE_PREFIX)) {
      await handleScreeningIgnore(client, btn);
      return;
    }
    if (btn.customId.startsWith(FEEDBACK_BTN_PREFIX)) {
      await handleFeedbackButton(btn);
      return;
    }
    if (btn.customId.startsWith(SA_BTN_PREFIX)) {
      await handleServerActionsButton(btn, serverActionsDeps);
      return;
    }
    if (btn.customId.startsWith(ASK_BTN_PREFIX)) {
      await handleAskButton(btn);
      return;
    }
  }

  async function handleStopButton(interaction: ButtonInteraction): Promise<void> {
    const threadId = interaction.customId.slice(STOP_BTN_PREFIX.length);
    const guildId = interaction.guildId;
    if (!guildId && interaction.channelId !== threadId) return;
    const conversation: ConversationRef = { surface: SURFACE, spaceId: guildId ?? "dm", conversationId: threadId };
    const by: AuthorRef = { surface: SURFACE, userId: interaction.user.id, username: interaction.user.username };
    const outcome = core.cancel(conversation, by);
    if (outcome.status === "no-active-turn") {
      await interaction.reply({ content: "No active loop to stop.", flags: MessageFlags.Ephemeral });
    } else if (outcome.status === "forbidden") {
      await interaction.reply({ content: "Only the person who triggered this loop can stop it.", flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content: "Stopping...", flags: MessageFlags.Ephemeral });
    }
  }

  async function handleAskButton(interaction: ButtonInteraction): Promise<void> {
    const parts = interaction.customId.slice(ASK_BTN_PREFIX.length).split(":");
    if (parts.length !== 2) return;
    const [threadId, indexStr] = parts;
    const choiceIndex = parseInt(indexStr, 10);

    const pending = loadPendingQuestion(threadId);
    if (!pending || pending.messageId !== interaction.message.id || interaction.channelId !== threadId || isNaN(choiceIndex) || choiceIndex < 0 || choiceIndex >= pending.choices.length) {
      await interaction.reply({ content: "This question expired or was replaced. Use the latest question in this thread.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.user.id !== pending.triggeredByUserId) {
      await interaction.reply({ content: `Only <@${pending.triggeredByUserId}> can respond to this question.`, flags: MessageFlags.Ephemeral });
      return;
    }
    const choice = pending.choices[choiceIndex];
    deletePendingQuestion(threadId);
    await interaction.deferUpdate();
    await disableAskButtons(interaction, pending.question, choice);

    const thread = await client.channels.fetch(threadId).catch(() => null);
    if (!thread?.isThread()) return;
    const guildId = thread.guildId;
    const guildConfig = config.guildConfig[guildId];
    if (!guildConfig) return;
    const conversation: ConversationRef = { surface: SURFACE, spaceId: guildId, conversationId: threadId };

    await withInteractionSpan("discord.interaction", { "discord.thread_id": threadId, "discord.guild_id": guildId, "discord.user_id": interaction.user.id, "discord.trigger": "ask_question_choice" }, async (span) => {
      const emojiMap = buildEmojiMap(guildConfig.emojis ?? []);
      const { initialThreadContext } = store.load(conversation);
      const by = await memberAuthor(thread, interaction.user.id, guildConfig.allowedRoles);
      const channel = threadChannelRef(thread);
      const tracker = new ToolProgressTracker(thread);
      const hosts = buildHosts(client, guildId, {
        thread, sandboxHost: deps.sandboxHost,
        requester: { id: interaction.user.id, username: interaction.user.username },
      });
      const session = new DiscordSurfaceSession({
        client,
        thread,
        guildId,
        emojiMap,
        hosts,
        toolTracker: tracker,
        channel,
        threadContext: initialThreadContext ?? undefined,
        threadChannelId: thread.id,
        behavior: behaviorFor(guildId),
      });
      try {
        await runThroughCore(conversation, thread, tracker, span, () => core.resume(conversation, { kind: "question-answer", choice, by }, session));
      } finally {
        dropUnsubmittedDraft(hosts);
      }
    });
  }

  /** Background server scan on a THROWAWAY conversation (`__scan__<threadId>`) so the scan turn's
   *  history + frozen threadContext never land on the real conversation. Best-effort: a failure is
   *  logged and swallowed so the triggering turn still runs (with limited awareness). */
  async function runBackgroundScan(
    guildId: string,
    thread: ThreadChannel,
    author: AuthorRef,
    channel: ChannelRef,
    emojiMap: Record<string, string>,
  ): Promise<void> {
    try {
      if (memory.getServerContext(sharedKey("discord", guildId)) !== null) return;
      const scanConv: ConversationRef = { surface: SURFACE, spaceId: guildId, conversationId: `__scan__${thread.id}` };
      const scanTracker = new ToolProgressTracker(thread);
      const scanSession = new DiscordSurfaceSession({
        client, thread, guildId, emojiMap, hosts: buildHosts(client, guildId), toolTracker: scanTracker,
        attachFeedback: false, channel, behavior: behaviorFor(guildId),
      });
      const scanInbound: InboundMessage = { conversation: scanConv, author, text: SCAN_QUERY, serverScan: true, channel };
      const result = await core.handleInbound(scanInbound, scanSession);
      if (result.status === "error") logger.warn({ guildId }, "initial server scan failed");
    } catch (err) {
      logger.warn({ err, guildId }, "background server scan failed (answering with limited awareness)");
    }
  }

  // ── Message cache lifecycle ─────────────────────────────────────────────────
  client.on(Events.MessageUpdate, (oldMsg, newMsg) => {
    if (!newMsg.guildId || newMsg.partial) return;
    // Without MessageContent the update is blank and would overwrite a good cached row.
    if (config.discordMessageContent) updateMessageContent(newMsg.id, buildMessageContent(newMsg as Message), newMsg.editedTimestamp ?? Date.now());
    // Unfurled embeds arrive as an update with unchanged content: only the image checks need rerunning.
    const contentChanged = oldMsg.partial || oldMsg.content !== newMsg.content;
    if (!newMsg.author.bot) screenDiscordMessage(client, newMsg as Message<true>, { skipText: !contentChanged });
  });
  client.on(Events.MessageDelete, (message) => {
    if (!message.guildId) return;
    softDeleteMessage(message.id);
    handleScreeningDeletes(client, message.guildId, [message.id]);
  });
  client.on(Events.MessageBulkDelete, (messages, channel) => {
    for (const id of messages.keys()) softDeleteMessage(id);
    handleScreeningDeletes(client, channel.guildId, [...messages.keys()]);
  });
  client.on(Events.GuildAuditLogEntryCreate, (entry, guild) => handleScreeningAuditEntry(client, entry, guild));
  client.on(Events.AutoModerationActionExecution, (execution) => handleScreeningAutomod(client, execution));

  async function recoverTurns() {
    await Promise.all(core.listResumableRuns(SURFACE).map(async run => {
      const { conversation } = run;
      try {
        const restored = await recoverDiscordSession(deps, run);
        if (!restored) {
          logger.warn({ threadId: conversation.conversationId }, "Discord recovery route is no longer accessible");
          core.discardRecovery(run);
          return;
        }
        const { session, thread, tracker } = restored;
        try {
          await withInteractionSpan("discord.resume", { "discord.thread_id": thread.id }, span =>
            runThroughCore(conversation, thread, tracker, span, () => core.resumeInterrupted(run, session)));
        } finally {
          dropUnsubmittedDraft(session.hosts);
        }
      } catch (err) {
        core.discardRecovery(run);
        logger.error({ err, threadId: conversation.conversationId }, "Discord recovery failed");
      }
    }));
  }

  client.once(Events.ClientReady, async (c) => {
    logger.info({ tag: c.user.tag, messageContentRequested: c.options.intents.has(GatewayIntentBits.MessageContent) }, "Logged in");
    logger.info({ guilds: Object.keys(config.guildConfig) }, "Watching guilds");
    void handlers.track(recoverTurns()).catch(err => logger.error({ err }, "Could not list Discord runs"));
    if (config.discordMessageContent) startDreams(getDb(), c, memory);
    await registerWikiSyncCommands(c).catch((err) => logger.error({ err }, "failed to register wiki-sync commands"));
    await announceInterruptedApprovals(serverActionsDeps, interruptedApprovals);
    await sweepExpiredApprovals(serverActionsDeps);
    if (!core.isDraining()) timers.push(setInterval(() => void sweepExpiredApprovals(serverActionsDeps), APPROVAL_SWEEP_INTERVAL_MS));
  });

  // Startup cleanup schedules (ported from the old startBot()).
  deleteOldMessages();
  timers.push(setInterval(deleteOldMessages, 24 * 60 * 60 * 1000));
  // Database-wide retention runs before serving traffic and hourly in initDb().
  deleteStalePendingQuestions(24 * 60 * 60 * 1000);
  timers.push(setInterval(() => deleteStalePendingQuestions(24 * 60 * 60 * 1000), 60 * 60 * 1000));
  return {
    drainHandlers(timeoutMs: number) {
      for (const timer of timers) clearInterval(timer);
      return handlers.drainHandlers(timeoutMs);
    },
  };
}

// Helpers reused by the ask-button resume path.
function threadChannelRef(thread: ThreadChannel): ChannelRef {
  const isPrivate = thread.type === ChannelType.PrivateThread;
  return withContentNote({
    id: thread.id,
    name: thread.name,
    type: isPrivate ? "thread (private)" : "thread (public)",
    isPrivate,
    parentChannelId: thread.parentId ?? undefined,
    parentChannelName: thread.parent?.name ?? undefined,
  });
}

async function memberAuthor(thread: ThreadChannel, userId: string, allowedRoles: string[]): Promise<AuthorRef> {
  const member = await thread.guild.members.fetch(userId).catch(() => null);
  const roles = member
    ? [...member.roles.cache.values()].filter((r) => r.id !== thread.guild.roles.everyone.id).sort((a, b) => b.position - a.position).map((r) => ({ id: r.id, name: r.name }))
    : [];
  const username = member?.user.username ?? null;
  const displayName = member && member.displayName !== member.user.username ? member.displayName : null;
  return { surface: "discord", userId, username, displayName, isModerator: member?.roles.cache.hasAny(...allowedRoles) ?? false, roles };
}

async function disableAskButtons(interaction: ButtonInteraction, question: string, chosen: string): Promise<void> {
  try {
    const expanded = renderDiscordText(question, interaction.guildId ?? "");
    const container = buildTextDisplayContainer(`${expanded}\n-# Selected: ${chosen}`);
    await interaction.editReply({ components: [container], flags: MessageFlags.IsComponentsV2 });
  } catch {
    // Non-critical — if we can't update the message, just continue.
  }
}
