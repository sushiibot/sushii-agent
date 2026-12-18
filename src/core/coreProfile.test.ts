import { describe, expect, test } from "bun:test";
import { assembleSystemPrompt } from "./systemPrompt.ts";
import { updateProfileEntry } from "./tools/portable/tools.ts";
import { CORE_PROFILE_TITLE } from "./stores/index.ts";
import type { MemoryEntry, SpaceMemoryStore, ToolContext } from "./contracts.ts";

describe("core profile — update_profile tool", () => {
  function fakeStore(): SpaceMemoryStore & { last?: { spaceId: string; title: string; content: string } } {
    const store = {
      last: undefined as { spaceId: string; title: string; content: string } | undefined,
      getServerContext: () => null,
      setServerContext: () => {},
      listTitles: () => [],
      count: () => 0,
      read: (): MemoryEntry | null => null,
      search: () => [],
      upsert(spaceId: string, title: string, content: string) {
        this.last = { spaceId, title, content };
        return { ok: true as const };
      },
      delete: () => false,
    };
    return store;
  }

  test("only an explicit DM style request may save an allowlisted preference", async () => {
    const store = fakeStore();
    const ctx = { owner: { userId: "u" }, memory: store,
      notebook: { private: true, editable: true, key: "private:principal:owner", authored: "remember style: concise" },
    } as unknown as ToolContext;
    await updateProfileEntry.execute({ content: "invented biography" }, ctx);
    expect(store.last).toEqual({ spaceId: "private:principal:owner", title: CORE_PROFILE_TITLE, content: "concise" });
    store.last = undefined;
    ctx.notebook!.authored = "I prefer longer replies";
    await updateProfileEntry.execute({ content: "detailed" }, ctx);
    expect(store.last).toBeUndefined();
  });

  test("blank content is rejected without writing", async () => {
    const store = fakeStore();
    const ctx = { space: { surface: "discord" as const, spaceId: "dm" }, memory: store } as unknown as ToolContext;
    const res = await updateProfileEntry.execute({ content: "   " }, ctx);
    expect(res.content).toContain("verified owner");
    expect(store.last).toBeUndefined();
  });
});
