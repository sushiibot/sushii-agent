import { expect, mock, test } from "bun:test";
import type { Client, Message } from "discord.js";
import { DiscordHost } from "./discordHost.ts";
import { ComponentType } from "discord.js";
import { discordImageUrls, discordMessageAttachments, isImageAttachment, replyQuote } from "../../../utils/flattenMessage.ts";

function fakeHost(guildId: string, dm = false) {
  const fetch = mock(async (_options: { message: string; force: boolean }) => ({
    id: "m", channelId: "c", content: "fresh text", createdTimestamp: 1000,
    attachments: new Map([["photo", { name: "photo.png", url: "https://cdn.discordapp.com/photo.png" }]]),
    components: [], embeds: [], messageSnapshots: new Map(), stickers: new Map(),
    author: { id: "a", username: "alice", displayName: "alice" },
  }));
  const channel = { guildId, isDMBased: () => dm, isTextBased: () => true, messages: { fetch } };
  const client = { channels: { fetch: async () => channel } } as unknown as Client<true>;
  return { host: new DiscordHost(client, "guild", undefined), fetch };
}
const source = { channelId: "c", messageId: "m" };

test("image inspection cannot read another server or a DM", async () => {
  for (const { host, fetch } of [fakeHost("other"), fakeHost("guild", true)]) {
    expect(await host.fetchMessageImageUrls(source)).toHaveProperty("error");
    expect(fetch).not.toHaveBeenCalled();
  }
});

test("exact channel and image lookups force fresh REST data", async () => {
  const { host, fetch } = fakeHost("guild");
  expect(await host.fetchMessageImageUrls(source)).toEqual(["https://cdn.discordapp.com/photo.png"]);
  expect(await host.fetchChannelMessages(source)).toEqual([expect.objectContaining({ content: expect.stringContaining("fresh text") })]);
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const args of fetch.mock.calls) expect(args).toEqual([{ message: "m", force: true }]);
});

test("forwarded images and proxied embeds are deduplicated and external URLs excluded", () => {
  const image = "https://media.discordapp.net/preview.webp";
  const item = {
    attachments: new Map(), components: [],
    embeds: [{ image: { proxyURL: image }, thumbnail: { url: "https://example.org/x.png" } }],
  };
  const forward = { ...item, attachments: new Map([["a", { name: "a.jpg", url: "https://cdn.discordapp.com/a.jpg" }]]) };
  expect(discordImageUrls({ ...item, messageSnapshots: new Map([["s", forward]]) } as unknown as Message))
    .toEqual([image, "https://cdn.discordapp.com/a.jpg"]);
});

test("live attachment fetches enforce guild isolation and force REST", async () => {
  for (const { host, fetch } of [fakeHost("other"), fakeHost("guild", true)]) {
    expect(await host.fetchMessageAttachments(source)).toHaveProperty("error");
    expect(fetch).not.toHaveBeenCalled();
  }
  const { host, fetch } = fakeHost("guild");
  expect(await host.fetchMessageAttachments(source)).toEqual([expect.objectContaining({ name: "photo.png" })]);
  expect(fetch.mock.calls).toEqual([[{ message: "m", force: true }]]);
});

test("long reply quotes retain null-MIME images, forwarded files and nested file components", () => {
  const base = "https://cdn.discordapp.com/synthetic/";
  const image = { name: "photo.png", contentType: null, url: base + "photo.png" };
  const pdf = { name: "paper.pdf", url: base + "paper.pdf" };
  const item = { embeds: [], stickers: new Map(), components: [], attachments: new Map([["a", image]]) };
  const message = {
    ...item, content: "x".repeat(5000),
    messageSnapshots: new Map([["s", {
      ...item, attachments: new Map([["b", pdf]]),
      components: [{ type: ComponentType.Container, components: [
        { type: ComponentType.File, file: { url: pdf.url + "?new=1" } },
        { type: ComponentType.File, file: { url: base + "extra.pdf" } },
      ] }],
    }]]),
  } as unknown as Message;
  expect(isImageAttachment(image)).toBe(true);
  expect(discordMessageAttachments(message).map(a => a.name)).toEqual(["photo.png", "paper.pdf", "extra.pdf"]);
  const quote = replyQuote(message);
  expect(quote.length).toBeLessThanOrEqual(4000);
  expect(quote).toContain("[image: photo.png]");
  expect(quote).toContain("[file: paper.pdf]");
  expect(quote).toContain("[file: extra.pdf]");
});

test("Discord forwards all eligible image URLs so the caller can report omissions", () => {
  const files = Array.from({ length: 9 }, (_, i) => ({
    name: `${i}.png`, url: `https://cdn.discordapp.com/${i}.png`,
    contentType: i === 8 ? "image/svg+xml" : "image/png; charset=binary",
  }));
  const message = { attachments: files, components: [], embeds: [], messageSnapshots: new Map() };
  expect(discordImageUrls(message as unknown as Message)).toEqual(files.slice(0, 8).map(f => f.url));
});
