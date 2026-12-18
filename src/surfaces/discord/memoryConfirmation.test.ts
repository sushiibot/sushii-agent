import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client, ComponentType, Events, InteractionType, Message, type MessageCreateOptions, type ThreadChannel } from "discord.js";
import { config } from "../../config.ts";
import { confirmServerMemory } from "./memoryConfirmation.ts";

const guildId = "001";
const authorId = "002";
const previous = { guildConfig: config.guildConfig, principals: config.principals };
const clients: Client[] = [];
beforeEach(() => {
  config.guildConfig = { [guildId]: { allowedRoles: ["mod"] } };
  config.principals = {};
});
afterEach(async () => {
  Object.assign(config, previous);
  for (const client of clients.splice(0)) await client.destroy();
});

const note = { title: "Server convention", before: "old", after: "```\n@everyone\n\u202Etest" };

async function fixture(opts: {
  after?: string | null;
  beforeSend?: Promise<void>;
  onFetch?: () => Promise<void>;
  signal?: AbortSignal;
} = {}) {
  const client = new Client({ intents: [] });
  clients.push(client);
  const controller = new AbortController();
  const edits: MessageCreateOptions[] = [];
  const replies: unknown[] = [];
  const fetches: unknown[] = [];
  const roles = new Set(["mod"]);
  const payloads: MessageCreateOptions[] = [];
  const message = {
    client,
    guildId,
    id: "003",
    channelId: "004",
    createMessageComponentCollector: Message.prototype.createMessageComponentCollector,
    edit: async (payload: MessageCreateOptions) => { edits.push(payload); },
  };
  const thread = {
    guildId,
    guild: { members: { fetch: async (params: unknown) => {
      fetches.push(params);
      await opts.onFetch?.();
      return { id: authorId, roles: { cache: roles } };
    } } },
    send: async (payload: MessageCreateOptions) => {
      payloads.push(payload);
      if (opts.beforeSend) await opts.beforeSend;
      return message;
    },
  } as unknown as ThreadChannel;

  const result = confirmServerMemory(thread, authorId, {
    ...note, after: opts.after === undefined ? note.after : opts.after, signal: opts.signal ?? controller.signal,
  });
  await Promise.resolve();
  const payload = payloads[0];
  const buttons = (payload?.components?.[0] as { toJSON(): { components: { custom_id: string }[] } } | undefined)?.toJSON().components;
  const click = (customId: string, userId = authorId, messageId = message.id) => {
    client.emit(Events.InteractionCreate, {
      id: crypto.randomUUID(), type: InteractionType.MessageComponent, componentType: ComponentType.Button,
      guildId, channelId: message.channelId, message: { id: messageId }, user: { id: userId },
      customId, reply: async (p: unknown) => { replies.push(p); }, deferUpdate: async () => {},
    } as never);
  };
  return { client, result, replies, controller, payload, edits, fetches, roles, click,
    confirm: buttons?.[0].custom_id ?? "", cancel: buttons?.[1].custom_id ?? "" };
}

test("shared notes show the exact change and only the matching author, message and nonce can approve", async () => {
  const a = await fixture();
  const b = await fixture();
  expect(a.payload.allowedMentions?.parse).toEqual([]);
  const content = a.payload.content!;
  expect(content.split("```")).toHaveLength(3);
  expect(content).not.toContain("\u202E");
  expect(JSON.parse(content.split("```json\n")[1].split("\n```")[0])).toEqual(note);
  a.click(a.confirm, "other");
  a.click(a.confirm, authorId, "other");
  a.click(b.confirm);
  await Bun.sleep(0);
  expect(a.replies).toHaveLength(1);
  expect(a.fetches).toEqual([]);
  expect(a.edits).toEqual([]);
  a.click(a.confirm);
  expect(await a.result).toBe(true);
  expect(a.fetches).toEqual([{ user: authorId, force: true }]);
  expect(a.edits[0]).toMatchObject({ components: [], attachments: [] });
  expect(a.client.listenerCount(Events.InteractionCreate)).toBe(0);
  b.controller.abort();
  expect(await b.result).toBe(false);
});

test("long proposals use an exact attachment and delete requests show null as the proposed value", async () => {
  const after = "a".repeat(3000);
  const long = await fixture({ after });
  const file = long.payload.files![0] as { attachment: Buffer };
  expect(JSON.parse(file.attachment.toString())).toEqual({ ...note, after });
  long.click(long.cancel);
  expect(await long.result).toBe(false);
  expect(long.fetches).toEqual([]);
  const deletion = await fixture({ after: null });
  expect(deletion.payload.content).toContain('"after": null');
  deletion.click(deletion.confirm);
  expect(await deletion.result).toBe(true);
});

test("revoked role and failed member fetch deny consent, while a linked owner can confirm", async () => {
  const revoked = await fixture();
  revoked.roles.clear();
  revoked.click(revoked.confirm);
  expect(await revoked.result).toBe(false);
  const failed = await fixture({ onFetch: async () => { throw new Error("fetch failed"); } });
  failed.click(failed.confirm);
  expect(await failed.result).toBe(false);
  config.principals = { owner: { owner: true, identities: { discord: authorId } } };
  const owner = await fixture();
  owner.roles.clear();
  owner.click(owner.confirm);
  expect(await owner.result).toBe(true);
});

test("abort closes the collector and late clicks cannot authorize a change", async () => {
  const pending = await fixture();
  pending.controller.abort();
  expect(await pending.result).toBe(false);
  expect(pending.client.listenerCount(Events.InteractionCreate)).toBe(0);
  pending.click(pending.confirm);
  expect(pending.fetches).toHaveLength(0);
  const cancelled = await fixture({ signal: AbortSignal.abort() });
  expect(await cancelled.result).toBe(false);
  expect(cancelled.payload).toBeUndefined();
});

test("cancellation releases the agent during an unresolved send or permission check", async () => {
  const deferred = Promise.withResolvers<void>();
  const sending = await fixture({ beforeSend: deferred.promise });
  sending.controller.abort();
  expect(await sending.result).toBe(false);
  deferred.resolve();
  await Bun.sleep(0);
  expect(sending.edits[0]).toMatchObject({ components: [] });

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const checking = await fixture({ onFetch: () => { started.resolve(); return release.promise; } });
  checking.click(checking.confirm);
  await started.promise;
  checking.controller.abort();
  expect(await checking.result).toBe(false);
  release.resolve();
  expect(checking.edits[0].content).toContain("No change was made");
});
