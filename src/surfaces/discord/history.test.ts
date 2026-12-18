import type { Message } from "discord.js";
import { expect, test } from "bun:test";
import { formatHistory, recentContext, referencesPriorMessages } from "./history.ts";

const msg = { id: "1", channelId: "77", authorId: "44", username: "alice", bot: false, createdTimestamp: 1000, text: "first" };

test("history preserves source channel, bot answers and chronological order, skipping blanks", () => {
  const result = formatHistory([
    { ...msg, id: "3", bot: true, createdTimestamp: 3000, text: "last" },
    { ...msg, id: "2", text: "[empty message]" }, msg,
  ]);
  expect(result).toBe("msg:77/1 t:1:R u:44 (alice): first\nmsg:77/3 t:3:R u:44 (alice [bot]): last");
});

test("history keeps the newest message when the window is full", () => {
  const result = formatHistory([msg, { ...msg, id: "2", text: "x".repeat(500) }], 90);
  expect(result.length).toBe(90);
  expect(result).toStartWith("msg:77/2");
  expect(result).toEndWith("…");
});

test("ambiguous follow-ups can request visible recent history", () => {
  for (const text of ["what does it mean?", "explain that", "see ABOVE", "your last reply"]) expect(referencesPriorMessages(text)).toBe(true);
  expect(referencesPriorMessages("is the aboveground pool open?")).toBe(false);
});

test("a blank starter is recovered from the parent even with a full thread window", async () => {
  const source = {
    id: "1", channelId: "parent", createdTimestamp: 1, content: "opening question",
    author: { id: "a", username: "alice" }, attachments: new Map(), components: [],
    embeds: [], messageSnapshots: new Map(), stickers: new Map(),
  };
  const channel = {
    id: "1", isThread: () => true,
    messages: { fetch: async ({ before }: { before: string }) => {
      expect(before).toBe("3");
      return new Map([
        ["1", { ...source, channelId: "1", content: "" }],
        ["2", { ...source, id: "2", channelId: "1", createdTimestamp: 2, content: "x".repeat(8100) }],
      ]);
    } },
    fetchStarterMessage: async (options: unknown) => {
      expect(options).toEqual({ force: true });
      return source;
    },
  };
  const result = await recentContext({ id: "3", createdTimestamp: 3, channel } as unknown as Message, 20, () => {});
  expect(result).toStartWith("msg:parent/1");
  expect(result).toContain("opening question\nmsg:1/2");
  expect(result.length).toBe(8000);
});
