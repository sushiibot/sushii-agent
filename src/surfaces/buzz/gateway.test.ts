import { describe, expect, test } from "bun:test";
import type { AgentReply, AgentTurnResult, InboundMessage, SandboxHost, SurfaceSession } from "../../core/contracts.ts";
import { startBuzzSurface, type CursorStore, type ServerContextStore } from "./gateway.ts";
import type { BuzzChannel, BuzzChannelType, BuzzClient, BuzzEvent, BuzzSendResult, PresenceStatus } from "./buzzClient.ts";
import type { AgentCore } from "../../core/contracts.ts";

const tick = () => new Promise((r) => setTimeout(r, 20));

function event(overrides: Partial<BuzzEvent> = {}): BuzzEvent {
  return { id: "evt1", pubkey: "user1", kind: 9, content: "hey @sushii", createdAt: 1000, tags: [["h", "chan-uuid"]], ...overrides };
}

function fakeReply(): AgentReply {
  return { segments: [{ kind: "text", text: "hi there" }], usage: { model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 0, contextLimit: 1 }, toolTrace: [], cancelled: false };
}

/** Records inbounds and drives session.deliver so the full subscribe→core→session→send path runs. */
function fakeCore(inbounds: { inbound: InboundMessage; session: SurfaceSession }[]): AgentCore {
  return {
    async handleInbound(inbound, session): Promise<AgentTurnResult> {
      inbounds.push({ inbound, session });
      await session.deliver(fakeReply());
      return { status: "completed", reply: fakeReply() };
    },
    isDraining: () => false,
    async drain() {},
    listResumableRuns: () => [],
    discardRecovery() {},
    async resumeInterrupted() { return { status: "interrupted" }; },
    async resume() { return { status: "error", message: "n/a" }; },
    appendSystemNote() {},
    cancel() { return { status: "no-active-turn" }; },
  };
}

interface FakeClientOpts {
  ownPubkey?: string;
  profiles?: string[];
  presence?: PresenceStatus[];
  reactions?: { eventId: string; emoji: string }[];
  channels?: BuzzChannel[];
  channelsThrow?: boolean;
  channelsCalls?: { n: number };
  subscribedSince?: { value: number };
  edits?: { channelId: string; targetEventId: string; content: string }[];
  channelTypes?: Record<string, BuzzChannelType | "unknown">;
}

function fakeClient(
  events: BuzzEvent[],
  sends: { channelId: string; content: string; replyToId?: string }[],
  opts: FakeClientOpts = {},
): BuzzClient {
  const self = opts.ownPubkey ?? "me";
  return {
    async ownPubkey() { return self; },
    async setProfile(name) { opts.profiles?.push(name); },
    async setPresence(status) { opts.presence?.push(status); },
    subscribeMentions(sinceTs, onEvent) {
      if (opts.subscribedSince) opts.subscribedSince.value = sinceTs;
      // Mirror the real client: skip our own events, deliver the rest.
      for (const e of events) if (e.pubkey !== self) void onEvent(e);
      return { stop: () => {} };
    },
    async send(channelId, content, replyToId): Promise<BuzzSendResult> {
      sends.push({ channelId, content, replyToId });
      return { eventId: "reply-evt", accepted: true };
    },
    async edit(channelId, targetEventId, content) { opts.edits?.push({ channelId, targetEventId, content }); },
    async react(eventId, emoji) { opts.reactions?.push({ eventId, emoji }); },
    async channelsList() {
      if (opts.channelsCalls) opts.channelsCalls.n++;
      if (opts.channelsThrow) throw new Error("not admitted");
      return opts.channels ?? [];
    },
    async channelType(channelId): Promise<BuzzChannelType | "unknown"> {
      return opts.channelTypes?.[channelId] ?? "stream";
    },
  };
}

function memCursor(initial = 0): CursorStore & { value: number } {
  const store = { value: initial, get() { return store.value; }, set(c: number) { store.value = c; } };
  return store;
}

/** Fresh server-context port; starts null (first-run) unless seeded. */
function memServerContext(initial: string | null = null): ServerContextStore & { value: string | null } {
  const store = { value: initial, get() { return store.value; }, set(c: string) { store.value = c; } };
  return store;
}

describe("startBuzzSurface subscription", () => {
  test("the configured sandbox reaches Buzz turns without a wiki or Discord host", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const sandboxHost = {} as SandboxHost;
    const surface = startBuzzSurface({
      core: fakeCore(inbounds), client: fakeClient([event()], []), cursor: memCursor(), serverContext: memServerContext(), sandboxHost,
    });
    await tick();
    surface.stop();
    expect(inbounds[0].session.hosts.sandbox).toBe(sandboxHost);
    expect(inbounds[0].session.hosts.discord).toBeUndefined();
  });

  test("builds an InboundMessage from a mention and replies via the client", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const sends: { channelId: string; content: string; replyToId?: string }[] = [];
    const cursor = memCursor(500);
    const surface = startBuzzSurface({ core: fakeCore(inbounds), client: fakeClient([event()], sends), cursor, serverContext: memServerContext() });
    await tick();
    surface.stop();

    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].inbound.conversation).toEqual({
      surface: "buzz",
      spaceId: "buzz",
      conversationId: "evt1",
      isPrivate: false,
      privacyUnverified: false,
    });
    expect(inbounds[0].inbound.author).toMatchObject({ surface: "buzz", userId: "user1" });
    expect(inbounds[0].inbound.text).toBe("hey @sushii");
    expect(sends).toEqual([{ channelId: "chan-uuid", content: "hi there", replyToId: "evt1" }]);
    expect(cursor.value).toBe(1000); // advanced after handling
  });

  test("ignores the agent's own messages (self-mention loop guard)", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const sends: { channelId: string; content: string; replyToId?: string }[] = [];
    const surface = startBuzzSurface({ core: fakeCore(inbounds), client: fakeClient([event({ pubkey: "me" })], sends), cursor: memCursor(500), serverContext: memServerContext() });
    await tick();
    surface.stop();
    expect(inbounds).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  test("uses the NIP-10 root event id as the conversation key inside a thread", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const threaded = event({ id: "reply-in-thread", tags: [["h", "chan-uuid"], ["e", "thread-root", "", "root"]] });
    const surface = startBuzzSurface({ core: fakeCore(inbounds), client: fakeClient([threaded], []), cursor: memCursor(500), serverContext: memServerContext() });
    await tick();
    surface.stop();
    expect(inbounds[0].inbound.conversation.conversationId).toBe("thread-root");
  });

  test("replies to the thread root, not the mention, so nesting stays one level deep", async () => {
    const sends: { channelId: string; content: string; replyToId?: string }[] = [];
    const threaded = event({ id: "reply-in-thread", tags: [["h", "chan-uuid"], ["e", "thread-root", "", "root"]] });
    const surface = startBuzzSurface({ core: fakeCore([]), client: fakeClient([threaded], sends), cursor: memCursor(500), serverContext: memServerContext() });
    await tick();
    surface.stop();
    expect(sends[0].replyToId).toBe("thread-root");
  });

  test("reacts with the sushi ack on the mention it picked up", async () => {
    const reactions: { eventId: string; emoji: string }[] = [];
    const surface = startBuzzSurface({ core: fakeCore([]), client: fakeClient([event()], [], { reactions }), cursor: memCursor(500), serverContext: memServerContext() });
    await tick();
    surface.stop();
    expect(reactions).toEqual([{ eventId: "evt1", emoji: "🍣" }]);
  });

  test("skips a mention with no channel tag", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const noChannel = event({ tags: [["e", "x"]] });
    const surface = startBuzzSurface({ core: fakeCore(inbounds), client: fakeClient([noChannel], []), cursor: memCursor(500), serverContext: memServerContext() });
    await tick();
    surface.stop();
    expect(inbounds).toHaveLength(0);
  });

  test("publishes display name and goes online on startup", async () => {
    const profiles: string[] = [];
    const presence: PresenceStatus[] = [];
    const surface = startBuzzSurface({ core: fakeCore([]), client: fakeClient([], [], { profiles, presence }), cursor: memCursor(500), serverContext: memServerContext(), displayName: "sushii-agent" });
    await tick();
    surface.stop();
    expect(profiles).toEqual(["sushii-agent"]);
    expect(presence[0]).toBe("online");
  });

  test("routes conversations into a per-relay space when spaceId is given", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const surface = startBuzzSurface({ core: fakeCore(inbounds), client: fakeClient([event()], []), cursor: memCursor(500), serverContext: memServerContext(), spaceId: "buzz:wss://a" });
    await tick();
    surface.stop();
    expect(inbounds[0].inbound.conversation.spaceId).toBe("buzz:wss://a");
  });

  test("routes a DM channel turn to private memory scope (isPrivate)", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const surface = startBuzzSurface({ core: fakeCore(inbounds), client: fakeClient([event()], [], { channelTypes: { "chan-uuid": "dm" } }), cursor: memCursor(500), serverContext: memServerContext("scanned") });
    await tick();
    surface.stop();
    expect(inbounds[0].inbound.conversation.isPrivate).toBe(true);
    expect(inbounds[0].inbound.conversation.privacyUnverified).toBe(false);
  });

  test("routes a public channel turn to the shared per-space scope (not private)", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const surface = startBuzzSurface({ core: fakeCore(inbounds), client: fakeClient([event()], [], { channelTypes: { "chan-uuid": "stream" } }), cursor: memCursor(500), serverContext: memServerContext("scanned") });
    await tick();
    surface.stop();
    expect(inbounds[0].inbound.conversation.isPrivate).toBe(false);
    expect(inbounds[0].inbound.conversation.privacyUnverified).toBe(false);
  });

  test("fails closed to private when the channel type is unresolved, and flags the private flag as unverified", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const surface = startBuzzSurface({ core: fakeCore(inbounds), client: fakeClient([event()], [], { channelTypes: { "chan-uuid": "unknown" } }), cursor: memCursor(500), serverContext: memServerContext("scanned") });
    await tick();
    surface.stop();
    expect(inbounds[0].inbound.conversation.isPrivate).toBe(true);
    expect(inbounds[0].inbound.conversation.privacyUnverified).toBe(true);
  });

  test("a fresh cursor (0) is initialized to ~now and used as the subscription since", async () => {
    const cursor = memCursor(0);
    const subscribedSince = { value: -1 };
    const before = Math.floor(Date.now() / 1000);
    const surface = startBuzzSurface({ core: fakeCore([]), client: fakeClient([], [], { subscribedSince }), cursor, serverContext: memServerContext() });
    await tick();
    surface.stop();
    expect(cursor.value).toBeGreaterThanOrEqual(before);
    expect(subscribedSince.value).toBeGreaterThanOrEqual(before);
  });

  test("scans the community into server context on first contact, before answering", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const ctx = memServerContext(null);
    const channels: BuzzChannel[] = [
      { id: "c1", name: "general", topic: "chit-chat", channelType: "stream" },
      { id: "c2", name: "dev", channelType: "stream" },
    ];
    const surface = startBuzzSurface({ core: fakeCore(inbounds), client: fakeClient([event()], [], { channels }), cursor: memCursor(500), serverContext: ctx });
    await tick();
    surface.stop();
    expect(ctx.value).toContain("#general (`c1`): chit-chat");
    expect(ctx.value).toContain("#dev (`c2`)");
    expect(inbounds).toHaveLength(1);
  });

  test("does not rescan when server context already exists", async () => {
    const ctx = memServerContext("already scanned");
    const channelsCalls = { n: 0 };
    const surface = startBuzzSurface({ core: fakeCore([]), client: fakeClient([event()], [], { channelsCalls }), cursor: memCursor(500), serverContext: ctx });
    await tick();
    surface.stop();
    expect(channelsCalls.n).toBe(0);
    expect(ctx.value).toBe("already scanned");
  });

  test("a turn error is reported to the channel, never silent", async () => {
    const sends: { channelId: string; content: string; replyToId?: string }[] = [];
    const core: AgentCore = {
      ...fakeCore([]),
      async handleInbound(): Promise<AgentTurnResult> { return { status: "error", message: "boom" }; },
    };
    const surface = startBuzzSurface({ core, client: fakeClient([event()], sends), cursor: memCursor(500), serverContext: memServerContext("scanned") });
    await tick();
    surface.stop();
    expect(sends).toHaveLength(1);
    expect(sends[0].content).toContain("went wrong");
    expect(sends[0].replyToId).toBe("evt1");
  });

  test("a thrown turn is reported to the channel, never silent", async () => {
    const sends: { channelId: string; content: string; replyToId?: string }[] = [];
    const core: AgentCore = {
      ...fakeCore([]),
      async handleInbound(): Promise<AgentTurnResult> { throw new Error("kaboom"); },
    };
    const surface = startBuzzSurface({ core, client: fakeClient([event()], sends), cursor: memCursor(500), serverContext: memServerContext("scanned") });
    await tick();
    surface.stop();
    expect(sends).toHaveLength(1);
    expect(sends[0].content).toContain("went wrong");
  });

  test("an empty completed reply is reported, never silent", async () => {
    const sends: { channelId: string; content: string; replyToId?: string }[] = [];
    const emptyReply: AgentReply = { ...fakeReply(), segments: [{ kind: "text", text: "   " }] };
    const core: AgentCore = {
      ...fakeCore([]),
      async handleInbound(_inbound, session): Promise<AgentTurnResult> { await session.deliver(emptyReply); return { status: "completed", reply: emptyReply }; },
    };
    const surface = startBuzzSurface({ core, client: fakeClient([event()], sends), cursor: memCursor(500), serverContext: memServerContext("scanned") });
    await tick();
    surface.stop();
    expect(sends).toHaveLength(1);
    expect(sends[0].content).toContain("wasn't able");
  });

  test("a failed scan does not block the turn and is not retried per-mention", async () => {
    const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
    const ctx = memServerContext(null);
    const channelsCalls = { n: 0 };
    const events = [event({ id: "evt1", createdAt: 1000 }), event({ id: "evt2", createdAt: 1001 })];
    const surface = startBuzzSurface({ core: fakeCore(inbounds), client: fakeClient(events, [], { channelsThrow: true, channelsCalls }), cursor: memCursor(500), serverContext: ctx });
    await tick();
    surface.stop();
    expect(ctx.value).toBeNull();
    expect(inbounds).toHaveLength(2); // both turns still handled
    expect(channelsCalls.n).toBe(1); // attempted once, not per-mention
  });
});

test("Buzz waits for authenticated relay, restores routing and suppresses trigger backfill", async () => {
  const inbounds: { inbound: InboundMessage; session: SurfaceSession }[] = [];
  const core = fakeCore(inbounds);
  const sandboxHost = {} as SandboxHost;
  const sends: { channelId: string; content: string; replyToId?: string }[] = [];
  const client = fakeClient([], sends);
  let ready!: () => void;
  let receive!: (event: BuzzEvent) => void | Promise<void>;
  let stopped = false;
  client.onceReady = callback => { ready = callback; };
  client.subscribeMentions = (_, handler) => { receive = handler; return { stop() { stopped = true; } }; };
  const author = { surface: "buzz", userId: "user1", username: null };
  const conversation = { surface: "buzz", spaceId: "relay1", conversationId: "root" };
  const run = {
    conversation, deliveryMeta: { channelId: "channel", threadRoot: "root", eventId: "evt1" },
    initiator: author, owner: author, lastUserAuthor: author, knownUsers: [], authoredText: "help",
    pendingQueue: [], status: "interrupted" as const, resumeAttempts: 0, startedAt: 1, updatedAt: 1,
  };
  const progress: string[] = [];
  const discarded: string[] = [];
  core.discardRecovery = run => discarded.push(run.conversation.spaceId);
  core.listResumableRuns = (surface, spaceId) => {
    expect([surface, spaceId]).toEqual(["buzz", "relay1"]);
    return [run, { ...run, conversation: { ...conversation, spaceId: "other" } }];
  };
  core.resumeInterrupted = async (_, session) => {
    expect(session.selfId).toBe("me");
    expect(session.hosts.sandbox).toBe(sandboxHost);
    await session.deliver(fakeReply());
    return { status: "completed", reply: fakeReply() };
  };
  const surface = startBuzzSurface({
    core, client, spaceId: "relay1", sandboxHost, cursor: memCursor(500), serverContext: memServerContext(),
    progress: { track: () => progress.push("track"), untrack: () => progress.push("untrack") },
  });
  await tick();
  expect(sends).toHaveLength(0);
  ready();
  await receive(event());
  await tick();
  surface.stop();
  expect(stopped).toBe(true);
  expect(inbounds).toHaveLength(0);
  expect(discarded).toEqual(["other"]);
  expect(progress).toEqual(["track", "untrack"]);
  expect(sends).toEqual([{ channelId: "channel", replyToId: "root", content: "hi there" }]);
});
