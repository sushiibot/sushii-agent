import { describe, expect, test } from "bun:test";
import { mentionsBot } from "./inbound.ts";

const BOT = "900";

function mentions(opts: { user?: boolean; roleOrEveryone?: boolean }) {
  return {
    has: (id: string) => id === BOT && Boolean(opts.user || opts.roleOrEveryone),
    users: { has: (id: string) => id === BOT && Boolean(opts.user) },
  };
}

describe("mentionsBot", () => {
  test("a direct user mention triggers with or without MessageContent", () => {
    expect(mentionsBot(mentions({ user: true }), BOT, true)).toBe(true);
    expect(mentionsBot(mentions({ user: true }), BOT, false)).toBe(true);
  });

  test("a role or @everyone ping triggers only with MessageContent", () => {
    expect(mentionsBot(mentions({ roleOrEveryone: true }), BOT, true)).toBe(true);
    expect(mentionsBot(mentions({ roleOrEveryone: true }), BOT, false)).toBe(false);
  });

  test("no mention never triggers", () => {
    expect(mentionsBot(mentions({}), BOT, true)).toBe(false);
    expect(mentionsBot(mentions({}), BOT, false)).toBe(false);
  });
});

test("a captioned image carries the parent channel and message IDs for inspect_image", async () => {
  const { buildTriggerText } = await import("./inbound.ts");
  const query = buildTriggerText({
    botId: BOT, rawContent: "<@900> what does this mean?", emojiMap: {}, authorId: "1", authorUsername: "alice", replyContext: "",
    source: { channelId: "222", messageId: "333", attachments: [{ name: "screen.png", image: true }] },
  });
  expect(query).toContain("msg:222/333");
  expect(query).toContain('image "screen.png"');
  expect(query).toEndWith("what does this mean?");
});

test("a bare ping on an image asks about the image without starting a moderation investigation", async () => {
  const { buildTriggerText } = await import("./inbound.ts");
  const query = buildTriggerText({
    botId: BOT, rawContent: "<@900>", emojiMap: {}, authorId: "1", authorUsername: "alex", replyContext: "",
    resolveBarePing: () => "Forwarded deployment notice",
    source: { channelId: "222", messageId: "333", imageCount: 1, attachments: [] },
  });
  expect(query).toContain("Forwarded deployment notice");
  expect(query).toContain("explain the attached image");
  expect(query).not.toContain("moderator");
});
