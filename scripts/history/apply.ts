// Receives JSON via remote.sh, never executable model output. Rebuild every note on the host.
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import {
  REST,
  Client,
  ChannelType,
  PermissionFlagsBits as P,
} from "discord.js";
import { config } from "../../src/config.ts";
import { secrets } from "../../src/secrets.ts";
import { MarkdownMemoryStore } from "../../src/core/stores/markdown.ts";
import { render, type Plan } from "./semantic.ts";
const input = {
  mode: process.env.HISTORY_MODE,
  plans: JSON.parse(
    Buffer.from(process.env.HISTORY_PAYLOAD!, "base64").toString(),
  ),
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const store = new MarkdownMemoryStore(
  join(dirname(config.databasePath), "memory"),
);
const api = new REST({ version: "10" }).setToken(secrets.DISCORD_BOT_TOKEN!);
const get = (path: string) => api.get(path as `/${string}`) as Promise<any>;
const client = new Client({ intents: [] });
const receipts: string[] = [];
async function handle(plan: Plan) {
  const { title } = plan;
  const g = plan.sources[0].g;
  if (!/^\d+$/.test(g) || !config.guildConfig[g]) throw Error("Unknown server");
  const key = "discord:" + g;
  const content = render(plan);
  if (content.length > 900) throw Error("Too long");
  const current = () => store.read(key, title);
  if (current()) {
    if (current()?.content === content) {
      console.error("Already present");
      return;
    }
    throw Error("Existing note preserved");
  }
  const guild = (client.guilds as any)._add({
    ...(await get("/guilds/" + g)),
    channels: await get("/guilds/" + g + "/channels"),
  });
  const roles = config.guildConfig[g].allowedRoles;
  const visible = (id: string) =>
    roles.length > 0 &&
    roles.every((r) =>
      guild.channels.cache
        .get(id)
        ?.permissionsFor(r)
        ?.has([P.ViewChannel, P.ReadMessageHistory]),
    );
  for (const r of plan.sources) {
    if (![r.thread, r.channel, r.id, r.parent].every((v) => /^\d+$/.test(v)))
      throw Error("Invalid reference");
    const thread = await get("/channels/" + r.thread);
    if (
      thread.guild_id !== g ||
      thread.type !== ChannelType.PublicThread ||
      thread.parent_id !== r.parent ||
      !visible(r.parent) ||
      !(r.thread === r.channel || (r.channel === r.parent && r.id === r.thread))
    )
      throw Error("Visibility changed");
    const m = await get("/channels/" + r.channel + "/messages/" + r.id);
    if (
      m.author.bot ||
      m.webhook_id ||
      hash(m.content) !== r.digest ||
      hash(g + ":" + m.author.id) !== r.author ||
      m.timestamp.slice(0, 10) !== r.date
    )
      throw Error("Stale source");
    const member = await get("/guilds/" + g + "/members/" + m.author.id);
    if (!roles.some((id) => member.roles.includes(id)))
      throw Error("Author no longer authorized");
  }
  if (input.mode === "apply") {
    if (current()) throw Error("Notebook changed");
    const result = store.upsert(key, title, content);
    if ("error" in result || current()?.content !== content)
      throw Error("Save verification failed");
    receipts.push(
      hash(JSON.stringify([key, title, current()!.createdAt, content])),
    );
    console.error("Verified saved note", title);
  } else console.log("Verified preview", title);
}
if (input.mode === "undo") {
  for (const receipt of input.plans) {
    if (!/^[a-f0-9]{64}$/.test(receipt)) throw Error("Invalid receipt");
    const hit = Object.keys(config.guildConfig)
      .flatMap((g) => {
        const k = "discord:" + g;
        return store
          .listTitles(k)
          .filter(
            (t) =>
              t.startsWith("History · ") || t === "Historical discussion index",
          )
          .map((title) => ({ k, title }));
      })
      .find(({ k, title }) => {
        const note = store.read(k, title);
        return (
          note &&
          hash(JSON.stringify([k, title, note.createdAt, note.content])) ===
            receipt
        );
      });
    if (!hit || !store.delete(hit.k, hit.title))
      throw Error("Index missing or changed. Rollback skipped.");
    console.log("Removed unchanged note");
  }
} else {
  try {
    for (const plan of input.plans) await handle(plan);
  } finally {
    // Preserve rollback for successful servers even if a later server fails.
    if (input.mode === "apply") console.log(JSON.stringify(receipts));
  }
}
