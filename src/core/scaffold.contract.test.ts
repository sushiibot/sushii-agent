import { describe, expect, mock, test } from "bun:test";
import type {
  AuthorRef,
  Compactor,
  ConversationData,
  ConversationRef,
  ConversationStore,
  HookEvents,
  HookName,
  InboundMessage,
  MemoryEntry,
  SpaceMemoryStore,
  SurfaceSession,
  ToolRegistry,
} from "./contracts.ts";
let lastUserInputs = "";
import { config } from "../config.ts";
import type { PrincipalConfig } from "../orchestration/principals.ts";

// Capture the params handed to generateText so we can assert on the assembled system prompt.
let lastSystemPrompt = "";
// Optional per-call script so a test can drive a multi-iteration turn (e.g. a tool call on call 1,
// then stop). Null → the default single-turn "done" response every other test relies on.
let modelScript: ((call: number) => Promise<unknown>) | null = null;
let modelCallCount = 0;
mock.module("ai", () => {
  const actual = require("ai") as typeof import("ai");
  return {
    ...actual,
    generateText: async (params: { messages?: { role: string; content: unknown }[] }) => {
      lastUserInputs = JSON.stringify(params.messages?.filter(m => m.role === "user"));
      const sysMsgs = (params.messages ?? []).filter((m) => m.role === "system");
      lastSystemPrompt = sysMsgs.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      if (modelScript) return modelScript(++modelCallCount);
      return {
        text: "done",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1 },
        response: { messages: [{ role: "assistant", content: "done" }] },
      };
    },
  };
});

const { createAgentCore } = await import("./agentCore.ts");

const ref: ConversationRef = { surface: "discord", spaceId: "guild1", conversationId: "thread1" };
function author(userId: string): AuthorRef {
  return { surface: "discord", userId, username: `user-${userId}` };
}
function inbound(text: string): InboundMessage {
  return { conversation: ref, author: author("u1"), text };
}

class FakeStore implements ConversationStore {
  data: ConversationData = { messages: [], initialThreadContext: null };
  saves = 0;
  load(): ConversationData {
    return this.data;
  }
  save(_ref: ConversationRef, data: ConversationData): void {
    this.data = data;
    this.saves++;
  }
  deleteStale(): void {}
}

class FakeMemory implements SpaceMemoryStore {
  getServerContext(): string | null {
    return null;
  }
  setServerContext(): void {}
  listTitles(): string[] {
    return [];
  }
  count(): number {
    return 0;
  }
  read(): MemoryEntry | null {
    return null;
  }
  search(): MemoryEntry[] {
    return [];
  }
  upsert(): { ok: true } | { error: string } {
    return { ok: true };
  }
  delete(): boolean {
    return false;
  }
}

class FakeHooks {
  handlers = new Map<HookName, ((ctx: unknown) => void)[]>();
  on<E extends HookName>(event: E, handler: HookEvents[E]): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler as (ctx: unknown) => void);
    this.handlers.set(event, list);
  }
  emit<E extends HookName>(event: E, ctx: Parameters<HookEvents[E]>[0]): void {
    for (const h of this.handlers.get(event) ?? []) h(ctx);
  }
}

function fakeSession(): SurfaceSession {
  return {
    capabilities: {
      richComponents: false,
      customEmoji: false,
      nativeTimestamps: false,
      threads: true,
      reactions: false,
      progress: false,
      interactiveChoices: true,
      typing: false,
      replyTo: false,
    },
    renderer: {
      renderText: (t) => t,
      promptGuidance: () => ({ sections: {} }),
      describeUser: (a) => a.username ?? a.userId,
    },
    selfId: "bot1",
    selfName: "bot",
    deliver: async () => ({}),
    hosts: {},
  };
}

const emptyTools: ToolRegistry = { resolve: () => [] };

function baseDeps(store: FakeStore) {
  return {
    model: { modelId: "test-model", contextLimit: 200_000 },
    store,
    memory: new FakeMemory(),
    tools: emptyTools,
    hooks: new FakeHooks(),
    behavior: "You are a test agent.",
  };
}

describe("scaffold contract — compaction + memory hook sites", () => {
  test("without compactor or memoryProvider, a turn completes and no memory block appears", async () => {
    const store = new FakeStore();
    const core = createAgentCore(baseDeps(store));
    const res = await core.handleInbound(inbound("hi"), fakeSession());
    expect(res.status).toBe("completed");
    expect(lastSystemPrompt).not.toContain("MEMORY-BLOCK");
  });

  test("a shared notebook is quoted outside the system prompt, never written into the transcript", async () => {
    const store = new FakeStore();
    const deps = baseDeps(store);
    deps.memory.getServerContext = (key?: string) => key === "discord:guild1" ? "TEST-MEMORY-BLOCK" : null;
    const core = createAgentCore(deps);
    await core.handleInbound(inbound("what do you know?"), fakeSession());
    expect(lastSystemPrompt).not.toContain("TEST-MEMORY-BLOCK");
    expect(lastUserInputs).toContain("TEST-MEMORY-BLOCK");
    expect(JSON.stringify(store.data)).not.toContain("TEST-MEMORY-BLOCK");
    await core.handleInbound({ ...inbound("hi"), author: author("u2") }, fakeSession());
    expect(lastUserInputs).toContain("TEST-MEMORY-BLOCK");
  });

  test("capability sections from the provider land in the system prompt, keyed to the initiator", async () => {
    const store = new FakeStore();
    let seen: unknown;
    const core = createAgentCore({
      ...baseDeps(store),
      capabilitySections: (turn) => {
        seen = turn;
        return "## Team\nTEST-CAPABILITY-SECTION";
      },
    });
    const res = await core.handleInbound(inbound("what can you do here?"), fakeSession());
    expect(res.status).toBe("completed");
    expect(lastSystemPrompt).toContain("TEST-CAPABILITY-SECTION");
    expect(seen).toMatchObject({ spaceId: "guild1", userId: "u1", isPrivate: false });
  });

  test("a private or unverified conversation cannot pull server context", async () => {
    const deps = baseDeps(new FakeStore());
    deps.memory.getServerContext = () => "SERVER-DATA";
    for (const privacyUnverified of [false, true]) {
      const res = await createAgentCore(deps).handleInbound({ ...inbound("hi"), conversation: { ...ref, isPrivate: true, privacyUnverified } }, fakeSession());
      expect(res.status).toBe("completed");
      expect(lastUserInputs + lastSystemPrompt).not.toContain("SERVER-DATA");
    }
  });

  test("onTurnEnd carries the initiator authorId + isPrivate for the deriver's write scope", async () => {
    const store = new FakeStore();
    const hooks = new FakeHooks();
    let seen: { authorId?: string; isPrivate?: boolean } = {};
    hooks.on("onTurnEnd", (ctx) => {
      seen = { authorId: ctx.authorId, isPrivate: ctx.isPrivate };
    });
    const core = createAgentCore({ ...baseDeps(store), hooks });
    await core.handleInbound(inbound("hi"), fakeSession());
    expect(seen).toEqual({ authorId: "u1", isPrivate: false });
  });

  test("a mid-loop message from another user attributes the deriver's write to THAT user, not the initiator", async () => {
    const store = new FakeStore();
    const hooks = new FakeHooks();
    let seenAuthor: string | undefined;
    hooks.on("onTurnEnd", (ctx) => { seenAuthor = ctx.authorId; });
    const core = createAgentCore({ ...baseDeps(store), hooks });

    // Call 1: while "generating", u2 interjects (queued mid-loop); return a tool call so the loop
    // runs a 2nd iteration and drains the queue. Call 2: stop. The last user message in history is
    // then u2's, so the deriver must attribute to u2.
    modelCallCount = 0;
    modelScript = async (call) => {
      if (call === 1) {
        await core.handleInbound(
          { conversation: ref, author: author("u2"), text: "u2 shares a durable fact" },
          fakeSession(),
        );
        return {
          text: "",
          toolCalls: [{ toolCallId: "t1", toolName: "noop", input: {} }],
          finishReason: "tool-calls",
          usage: { inputTokens: 1, outputTokens: 1 },
          response: { messages: [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "noop", input: {} }] }] },
        };
      }
      return {
        text: "done",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1 },
        response: { messages: [{ role: "assistant", content: "done" }] },
      };
    };
    try {
      await core.handleInbound(inbound("u1 starts the turn"), fakeSession());
    } finally {
      modelScript = null;
    }
    expect(seenAuthor).toBe("u2");
  });

  test("a broken notebook never breaks the turn", async () => {
    const deps = baseDeps(new FakeStore());
    deps.memory.getServerContext = () => { throw new Error("read error"); };
    expect((await createAgentCore(deps).handleInbound(inbound("hi"), fakeSession())).status).toBe("completed");
  });

  test("a Compactor that folds rewrites the run history and persists it", async () => {
    const store = new FakeStore();
    store.data = {
      messages: [
        { role: "user", content: "old-1" },
        { role: "assistant", content: "old-2" },
      ],
      initialThreadContext: null,
    };
    let sawMessages = 0;
    const compactor: Compactor = {
      maybeCompact: async ({ messages }) => {
        sawMessages = messages.length;
        return {
          messages: [{ role: "system", content: "SUMMARY: prior conversation folded" }],
          compacted: true,
          factCandidates: ["a durable fact"],
        };
      },
    };
    const core = createAgentCore({ ...baseDeps(store), compactor });
    const res = await core.handleInbound(inbound("continue"), fakeSession());
    expect(res.status).toBe("completed");
    expect(sawMessages).toBe(2); // saw the persisted history before the new turn was appended
    // The folded summary is persisted and used as the run's prefix.
    expect(JSON.stringify(store.data.messages)).toContain("SUMMARY: prior conversation folded");
  });

  test("a Compactor returning compacted:false leaves history untouched", async () => {
    const store = new FakeStore();
    store.data = { messages: [{ role: "user", content: "keep-me" }], initialThreadContext: null };
    const compactor: Compactor = {
      maybeCompact: async ({ messages }) => ({ messages, compacted: false, factCandidates: [] }),
    };
    const core = createAgentCore({ ...baseDeps(store), compactor });
    const res = await core.handleInbound(inbound("hi"), fakeSession());
    expect(res.status).toBe("completed");
    expect(JSON.stringify(store.data.messages)).toContain("keep-me");
  });
});

describe("user turns carry a send-time stamp", () => {
  test("the persisted user turn is stamped; a resumed conversation notes the gap", async () => {
    const store = new FakeStore();
    store.data = {
      messages: [
        { role: "user", content: "[Mon 2020-01-06 9:00 AM UTC] remind me to call the plumber" },
        { role: "assistant", content: "will do" },
      ],
      initialThreadContext: null,
    };
    const core = createAgentCore(baseDeps(store));
    await core.handleInbound(inbound("did that get done?"), fakeSession());
    const users = store.data.messages.filter((m) => m.role === "user").map((m) => m.content as string);
    expect(users[1]).toMatch(/^\[(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{4}-\d{2}-\d{2} \d{1,2}:\d{2} (AM|PM) UTC · \d+ days later\] did that get done\?$/);
  });
});

test("the stamp uses the platform send time when the surface supplies one", async () => {
  const store = new FakeStore();
  const core = createAgentCore(baseDeps(store));
  await core.handleInbound({ ...inbound("hello"), sentAt: new Date(Date.UTC(2026, 8, 27, 14, 40)) }, fakeSession());
  expect(store.data.messages[0]?.content).toBe("[Sun 2026-09-27 2:40 PM UTC] hello");
});
