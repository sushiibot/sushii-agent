import { afterEach, expect, spyOn, test } from "bun:test";
import { ChannelType, Events, type Client, type Message } from "discord.js";
import { config } from "../../config.ts";
import type { ActiveRun, SandboxHost, SpaceMemoryStore } from "../../core/contracts.ts";
import { createHookBus } from "../../core/hooks.ts";
import { createAgentCore } from "../../core/agentCore.ts";
import { SqliteConversationStore } from "../../core/stores/conversationStore.ts";
import { initDb, closeDb } from "../../db/index.ts";
import { drainForShutdown } from "../../shutdown.ts";
import { restoreDiscordSession, startDiscordSurface } from "./gateway.ts";
import { ToolProgressTracker } from "./delivery.ts";

const saved = { databasePath: config.databasePath, discordMessageContent: config.discordMessageContent, guildConfig: config.guildConfig, principals: config.principals };
afterEach(() => { Object.assign(config, saved); });

function fixture() {
  const author = { surface: "discord", userId: "user", username: "User" };
  const run: ActiveRun = {
    conversation: { surface: "discord", spaceId: "guild", conversationId: "thread" },
    initiator: author, owner: null, knownUsers: [], lastUserAuthor: author, pendingQueue: [],
    authoredText: "help", status: "running", resumeAttempts: 0, startedAt: 1, updatedAt: 1,
    deliveryMeta: { kind: "guild", guildId: "guild", threadId: "thread", channelId: "parent", triggerMessageId: "message" },
  };
  const sent: unknown[] = [];
  const member = { id: "user", user: { username: "User" }, roles: { cache: { hasAny: () => true } } };
  const thread = {
    id: "thread", guildId: "guild", parentId: "parent", type: ChannelType.PublicThread,
    isThread: () => true, viewable: true, sendable: true, permissionsFor: () => ({ has: () => true }),
    parent: { messages: { fetch: async () => ({ author: { id: "user" } }) } },
    guild: { members: { fetch: async () => member } },
    async send(payload: unknown) { sent.push(payload); return { id: "reply" }; },
  };
  const client = {
    user: { id: "bot", username: "bot" },
    channels: { fetch: async (id: string) => id === thread.id ? thread : null },
  } as unknown as Client<true>;
  const deps = { client, memory: {} as SpaceMemoryStore, sandboxHost: {} as SandboxHost };
  return { run, deps, thread, sent, member };
}

test("Discord rebuilds the thread, hosts and tracker only while access is still allowed", async () => {
  config.guildConfig = { guild: { allowedRoles: ["mod"] } };
  const { run, deps, thread, sent, member } = fixture();
  const restored = await restoreDiscordSession(deps, run);
  expect(restored?.tracker).toBeInstanceOf(ToolProgressTracker);
  expect(restored?.session.hosts.sandbox).toBe(deps.sandboxHost);
  expect(restored?.session.hosts.discord?.saveServerMemory).toBeFunction();
  expect(restored?.session.hosts.messageCache).toBeDefined();
  await restored!.session.setStatus("working");
  expect(sent).toHaveLength(1);
  thread.guildId = "other";
  expect(await restoreDiscordSession(deps, run)).toBeUndefined();
  thread.guildId = "guild";
  thread.sendable = false;
  expect(await restoreDiscordSession(deps, run)).toBeUndefined();
  thread.sendable = true;
  member.roles.cache.hasAny = () => false;
  expect(await restoreDiscordSession(deps, run)).toBeUndefined();
});

test("Discord recovery verifies the DM recipient and never attaches guild hosts", async () => {
  config.principals = { owner: { owner: true, identities: { discord: "user" } } };
  const { run, deps, thread } = fixture();
  run.conversation = { ...run.conversation, spaceId: "dm", isPrivate: true };
  run.deliveryMeta = { kind: "dm", threadId: "thread", channelId: "thread" };
  const dm = Object.assign(thread, { type: ChannelType.DM, recipientId: "other", partial: false });
  expect(await restoreDiscordSession(deps, run)).toBeUndefined();
  dm.recipientId = "user";
  const restored = await restoreDiscordSession(deps, run);
  expect(restored?.session.deliveryMeta).toMatchObject(run.deliveryMeta);
  expect(restored?.session.hosts).toEqual({ sandbox: deps.sandboxHost });
  expect(restored?.session.capabilities.interactiveChoices).toBe(false);
});

async function gateway() {
  config.databasePath = ":memory:";
  config.discordMessageContent = false;
  config.guildConfig = { guild: { allowedRoles: ["mod"] } };
  const store = new SqliteConversationStore(await initDb());
  const { deps, thread, run } = fixture();
  run.startedAt = run.updatedAt = Date.now();
  const hookBus = createHookBus();
  const core = createAgentCore({
    store, memory: deps.memory, hooks: hookBus, behavior: "", model: { modelId: "test", contextLimit: 1000 },
    tools: { resolve: () => [] },
  });
  let messageHandler!: (message: Message) => Promise<void>;
  let ready!: (client: Client<true>) => Promise<void>;
  Object.assign(deps.client, {
    options: { intents: { has: () => false } },
    on(event: string, fn: typeof messageHandler) { if (event === Events.MessageCreate) messageHandler = fn; },
    once(event: string, fn: typeof ready) { if (event === Events.ClientReady) ready = fn; },
  });
  const surface = startDiscordSurface({ ...deps, core, store, hookBus, makeWikiSourceContext: () => null });
  const channel = Object.assign(thread, {
    messages: { fetch: async () => new Map() }, fetchStarterMessage: async () => null,
    isTextBased: () => true, isDMBased: () => false,
  });
  const message = {
    client: deps.client, guildId: "guild", id: "message", content: "<@bot> hello", channel, channelId: channel.id,
    member: { roles: { cache: Object.assign(new Map([["mod", { id: "mod", name: "mod" }]]), { hasAny: () => true }) } },
    author: { id: "user", username: "user", bot: false }, createdTimestamp: Date.now(), createdAt: new Date(),
    mentions: { users: new Map([["bot", {}]]), roles: new Set(["mod"]), has: () => true },
    stickers: new Map(), attachments: new Map(), embeds: [], components: [], messageSnapshots: new Map(),
  };
  return {
    core, store, surface, hookBus, run, channel, client: deps.client,
    message: () => messageHandler(message as unknown as Message), ready: () => ready(deps.client),
    async close() { await surface.drainHandlers(500); closeDb(); },
  };
}

for (const transient of [false, true]) {
  test("Discord discards failed recovery after " + (transient ? "one 5xx retry" : "Unknown Member"), async () => {
    const g = await gateway();
    try {
      g.store.activeRuns.upsertActiveRun(g.run);
      let attempts = 0;
      g.channel.guild.members.fetch = async () => {
        attempts++;
        throw Object.assign(new Error(transient ? "Unavailable" : "Unknown Member"), { status: transient ? 503 : 404 });
      };
      await g.ready();
      await g.surface.drainHandlers(1000);
      expect(attempts).toBe(transient ? 2 : 1);
      expect(g.store.activeRuns.getActiveRun("discord:thread")).toBeUndefined();
      // Stop the fresh turn at model entry. A parked message would never reach onTurnStart.
      let started = false;
      g.hookBus.on("onTurnStart", ({ conversation, author }) => {
        started = true;
        g.core.cancel(conversation, author);
      });
      await g.message();
      expect(started).toBe(true);
      expect(JSON.stringify(g.store.load(g.run.conversation))).toContain("hello");
    } finally {
      await g.close();
    }
  });
}

test("Discord waits for history preparation and parks the message before disconnect", async () => {
  const g = await gateway();
  try {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    g.channel.messages.fetch = async () => {
      entered.resolve();
      await release.promise;
      return new Map();
    };
    const inbound = g.message();
    await entered.promise;
    let stopped = false;
    const drain = drainForShutdown([g.core], [g.surface], 1000).then(() => { stopped = true; });
    await Bun.sleep(0);
    expect(stopped).toBe(false);
    release.resolve();
    await drain;
    expect(g.store.activeRuns.getActiveRun("discord:thread")?.status).toBe("interrupted");
    expect(JSON.stringify(g.store.load(g.run.conversation))).toContain("hello");
    await inbound;
  } finally {
    await g.close();
  }
});

test("a parked Discord message releases its tracker before recovery uses a new one", async () => {
  const g = await gateway();
  const finalize = spyOn(ToolProgressTracker.prototype, "finalize");
  const add = spyOn(ToolProgressTracker.prototype, "add");
  try {
    g.store.activeRuns.upsertActiveRun(g.run);
    const [pending] = g.core.listResumableRuns("discord");
    await g.message();
    expect(g.store.activeRuns.getActiveRun("discord:thread")?.pendingQueue).toHaveLength(1);
    expect(finalize).toHaveBeenCalledTimes(1);
    g.core.discardRecovery(pending);
    g.core.handleInbound = async ({ conversation }) => {
      g.hookBus.emit("onToolsDispatched", { conversation, tools: [{ name: "lookup", input: {} }] });
      return { status: "interrupted" };
    };
    await g.message();
    expect(add).toHaveBeenCalledTimes(1);
    expect(finalize).toHaveBeenCalledTimes(2);
    expect(add.mock.contexts[0]).toBe(finalize.mock.contexts[1]);
    expect(add.mock.contexts[0]).not.toBe(finalize.mock.contexts[0]);
  } finally {
    finalize.mockRestore();
    add.mockRestore();
    await g.close();
  }
});

test("auto-mod does not post an anchor when shutdown starts during channel lookup", async () => {
  const g = await gateway();
  try {
    config.discordMessageContent = true;
    config.guildConfig.guild = { allowedRoles: ["mod"], modRoleId: "mod", alertsChannelId: "alerts" };
    let lookedUp = false;
    let sent = false;
    Object.assign(g.client.channels, { async fetch() {
      lookedUp = true;
      await g.core.drain(0);
      return { ...g.channel, send() { sent = true; } };
    } });
    await g.message();
    expect(lookedUp).toBe(true);
    expect(sent).toBe(false);
  } finally {
    await g.close();
  }
});
