import { expect, test } from "bun:test";
import { ComponentType, type ContainerBuilder, type MessageCreateOptions } from "discord.js";
import { buildComponentMessages } from "./delivery.ts";
import { splitDiagrams } from "./mermaid.ts";
import { DiscordSurfaceSession, type DiscordSurfaceSessionOptions } from "./session.ts";

const flow = "```mermaid\nflowchart LR\n A[Start] --> B[Finish]\n```";

async function deliver(attachFiles: boolean) {
  const messages: MessageCreateOptions[] = [];
  const session = new DiscordSurfaceSession({
    client: { user: { id: "bot", username: "agent" } },
    guildId: "guild",
    hosts: {},
    thread: {
      id: "thread",
      permissionsFor: () => ({ has: () => attachFiles }),
      send: async (msg: MessageCreateOptions) => {
        messages.push(msg);
        return { id: "sent" };
      },
    },
  } as unknown as DiscordSurfaceSessionOptions);
  await session.deliver({
    segments: [{ kind: "text", text: `Before\n---\n${flow}\nAfter` }],
    usage: { model: "test", inputTokens: 1, outputTokens: 1, contextTokens: 2, contextLimit: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
    toolTrace: [], cancelled: false,
  });
  expect(messages).toHaveLength(1);
  const components = (messages[0].components![0] as ContainerBuilder).toJSON().components;
  return { components, files: messages[0].files };
}

test("inline PNG stays between prose, with footer and feedback last", async () => {
  const { components, files } = await deliver(true);
  expect(components.map(c => c.type)).toEqual([
    ComponentType.TextDisplay, ComponentType.Separator, ComponentType.MediaGallery,
    ComponentType.TextDisplay, ComponentType.Separator, ComponentType.ActionRow,
  ]);
  expect(components[2]).toMatchObject({ items: [{ media: { url: "attachment://diagram-1.png" } }] });
  expect(components[3]).toMatchObject({ content: expect.stringContaining("After\n-# test") });
  const file = files![0] as { name: string; attachment: Buffer };
  expect(file.name).toBe("diagram-1.png");
  expect(file.attachment.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
}, 10000);

test("missing Attach Files keeps the source", async () => {
  const { components, files } = await deliver(false);
  expect(files).toBeUndefined();
  expect(JSON.stringify(components)).toContain("flowchart LR");
});

test("literal examples, incomplete fences and unsupported diagrams survive unchanged", async () => {
  for (const text of ["````md\n" + flow + "\n````", flow.slice(0, -1), flow.replace("flowchart LR", "gantt"), flow.replace("mermaid", "js")]) {
    expect(await splitDiagrams(text)).toEqual([text]);
  }
});

test("each message carries only its own diagrams across a text limit split", async () => {
  const sequence = "```Mermaid\r\nsequenceDiagram\r\nAlice->>Bob: Hello\r\n```";
  const parts = await splitDiagrams(`${flow}\n${"a".repeat(3500)}\n---\n${"b".repeat(600)}\n${sequence}`);
  const messages = buildComponentMessages(parts);
  expect(messages.map(m => m.files?.map(f => (f as { name: string }).name))).toEqual([["diagram-1.png"], ["diagram-2.png"]]);
}, 15000);
