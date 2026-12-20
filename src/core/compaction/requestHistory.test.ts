import { expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import { requestHistory, boundedToolOutput } from "./requestHistory.ts";

test("an oversized transcript omits whole old turns from the request only", () => {
  const messages: ModelMessage[] = [
    { role: "user", content: "x".repeat(5000) },
    { role: "assistant", content: "old reply" },
    { role: "user", content: "current question" },
    { role: "assistant", content: [{ type: "tool-call", toolName: "check", input: {}, toolCallId: "tc" }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "check", toolCallId: "tc", output: { type: "text", value: "ok" } }] },
    { role: "user", content: [{ type: "image", image: new URL("https://example.org/image") }] },
  ];
  const view = requestHistory(messages, 1000);
  expect(view[0].role).toBe("system");
  expect(view.slice(1)).toEqual(messages.slice(2));
  expect(requestHistory(messages, 10000)).toBe(messages);
  expect(messages).toHaveLength(6);
});

test("large tool results explicitly mark the partial data", () => {
  const content = boundedToolOutput("x".repeat(5000), 512);
  expect(content).toHaveLength(512);
  expect(content).toContain("truncated");
});

test("base64 pages have fixed vision costs, with labels and history still counted", () => {
  const messages: ModelMessage[] = [
    { role: "user", content: "Earlier question" },
    { role: "assistant", content: "Earlier answer" },
    { role: "user", content: "Inspect the report" },
    { role: "user", content: [
      { type: "text", text: "Synthetic page 1" },
      { type: "image", image: "data:image/png;base64," + "a".repeat(500_000) },
    ] },
  ];
  expect(requestHistory(messages, 4500)).toBe(messages);
  expect(requestHistory(messages, 4000).slice(1)).toEqual(messages.slice(2));
});
