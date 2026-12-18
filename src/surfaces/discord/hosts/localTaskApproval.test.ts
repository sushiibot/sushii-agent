import { expect, test } from "bun:test";
import { Client, ComponentType, Events, InteractionType, Message, type MessageCreateOptions } from "discord.js";
import { DiscordHost } from "./discordHost.ts";

const request = {
  ownerId: "111", conversationId: "222", project: "infra", title: "Check @everyone",
  prompt: "Check the alert\n<quoted_context>test</quoted_context>",
};

async function preview() {
  const client = new Client({ intents: [] }) as Client<true>;
  const controller = new AbortController();
  const host = new DiscordHost(client, "333", undefined);
  let payload!: MessageCreateOptions;
  const message = {
    client,
    id: "444",
    channelId: "555",
    createMessageComponentCollector: Message.prototype.createMessageComponentCollector,
    edit: async () => {},
  };
  client.users.send = (async (ownerId: string, options: MessageCreateOptions) => {
    expect(ownerId).toBe(request.ownerId);
    payload = options;
    return message;
  }) as unknown as typeof client.users.send;
  const result = host.confirmLocalTask({ ...request, signal: controller.signal });
  await Promise.resolve();
  const buttons = (payload.components![0] as { toJSON(): { components: { custom_id: string }[] } }).toJSON().components;
  const updates: unknown[] = [];
  const click = (customId: string, userId = request.ownerId, messageId = message.id) => {
    client.emit(Events.InteractionCreate, {
      id: crypto.randomUUID(),
      type: InteractionType.MessageComponent,
      componentType: ComponentType.Button,
      channelId: message.channelId,
      message: { id: messageId },
      user: { id: userId },
      customId,
      update: async (input: unknown) => { updates.push(input); },
    } as never);
  };
  return { client, controller, result, click, approve: buttons[0].custom_id, reject: buttons[1].custom_id, payload, updates };
}

test("Discord collector only accepts the owner on this exact preview and removes the controls", async () => {
  const { client, result, click, approve, payload, updates } = await preview();
  try {
    const file = payload.files![0] as { attachment: Buffer };
    expect(JSON.parse(file.attachment.toString())).toEqual({ project: request.project, title: request.title, prompt: request.prompt });
    expect(payload.content).toContain("/333/222");
    expect(payload.allowedMentions?.parse).toEqual([]);
    click(approve, "unexpected");
    click(approve, request.ownerId, "other-message");
    click("other-button");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(updates).toEqual([]);
    click(approve);
    expect(await result).toBe(true);
    expect(updates).toEqual([expect.objectContaining({ components: [], attachments: [] })]);
  } finally {
    await client.destroy();
  }
});

test("rejection and cancellation both close the collector without approval", async () => {
  for (const cancel of [true, false]) {
    const { client, result, click, reject, controller } = await preview();
    try {
      if (cancel) controller.abort();
      else click(reject);
      expect(await result).toBe(false);
      expect(client.listenerCount(Events.InteractionCreate)).toBe(0);
    } finally {
      await client.destroy();
    }
  }
});
