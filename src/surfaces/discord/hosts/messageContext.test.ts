import { expect, mock, test } from "bun:test";
import type { Client, Message } from "discord.js";
import { DiscordHost } from "./discordHost.ts";
import { discordImageUrls } from "../../../utils/flattenMessage.ts";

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
