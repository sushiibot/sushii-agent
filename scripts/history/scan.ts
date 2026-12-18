// Temporary on-host input. Never print Discord text or pass it to the operator CLI.
import { appendFileSync, writeFileSync } from "node:fs";
import { redact } from "./semantic.ts";
const path = process.env.HISTORY_PATH!;
writeFileSync(path, "", { mode: 0o600, flag: "wx" });
import {
  REST,
  Client,
  PermissionFlagsBits as P,
  ChannelType,
} from "discord.js";
import { config } from "../../src/config.ts";
import { secrets } from "../../src/secrets.ts";
import { createHash } from "node:crypto";

const api = new REST({ version: "10", retries: 2 }).setToken(
  secrets.DISCORD_BOT_TOKEN!,
);
const get = (path: string, args: Record<string, string> = {}) =>
  api.get(path as `/${string}`, {
    query: new URLSearchParams(args),
  }) as Promise<any>;
const client = new Client({ intents: [] });
const bot = await get("/users/@me");
const hash = (x: string) => createHash("sha256").update(x).digest("hex");
async function scan(g: string) {
  const roles = config.guildConfig[g].allowedRoles;
  const guild = (client.guilds as any)._add({
    ...(await get("/guilds/" + g)),
    channels: await get("/guilds/" + g + "/channels"),
  });
  const visible = (id: string) =>
    roles.length > 0 &&
    roles.every((r) =>
      guild.channels.cache
        .get(id)
        ?.permissionsFor(r)
        ?.has([P.ViewChannel, P.ReadMessageHistory]),
    );
  const threads = new Map<string, any>();
  for (let offset = 0; offset < 5000; offset += 25) {
    const res = await get("/guilds/" + g + "/messages/search", {
      author_id: bot.id,
      limit: "25",
      offset: String(offset),
    });
    if (
      !Array.isArray(res.messages) ||
      res.doing_deep_historical_index ||
      res.total_results > 5000
    )
      throw Error("Incomplete search");
    for (const t of res.threads ?? []) threads.set(t.id, t);
    if (offset + 25 >= res.total_results) break;
    if (!res.messages.length) throw Error("Short Discord page");
  }
  const eligible = [...threads.values()].filter(
    (t) =>
      t.guild_id === g &&
      t.type === ChannelType.PublicThread &&
      visible(t.parent_id),
  );
  const staff = new Map<string, Promise<boolean>>();
  const stats = {
    threads: threads.size,
    eligible: eligible.length,
    read: 0,
    staff: 0,
    failed: 0,
  };
  async function read(t: any) {
    const messages = [];
    for (;;) {
      const page = await get("/channels/" + t.id + "/messages", {
        limit: "100",
        ...(messages.length ? { before: messages.at(-1).id } : {}),
      });
      messages.push(...page);
      if (page.length < 100) break;
      if (messages.length >= 5000) throw Error("Long thread");
    }
    if (!messages.some((m) => m.author.id === bot.id)) return;
    if (messages.some((m) => m.type === 21) || t.owner_id === bot.id) {
      const starter = await get(
        "/channels/" + t.parent_id + "/messages/" + t.id,
      ).catch((e) => {
        if (e.status !== 404) throw e;
      });
      if (starter && !messages.some((m) => m.id === starter.id))
        messages.push(starter);
    }
    stats.read++;
    const names = messages
      .flatMap((m) => [m.author.username, m.author.global_name, m.member?.nick])
      .filter(Boolean);
    const rows = [];
    for (const m of messages.reverse()) {
      if (m.author.bot || m.webhook_id || !m.content) continue;
      const uid = m.author.id;
      if (!staff.has(uid))
        staff.set(
          uid,
          get("/guilds/" + g + "/members/" + uid)
            .then((u) => roles.some((r) => u.roles.includes(r)))
            .catch((e) => {
              if (e.status !== 404) throw e;
              return false;
            }),
        );
      if (!(await staff.get(uid))) continue;
      stats.staff++;
      const text = redact(m.content, names);
      if (!text) continue;
      rows.push({
        g,
        thread: t.id,
        parent: t.parent_id,
        channel: m.channel_id,
        id: m.id,
        author: hash(g + ":" + uid),
        date: m.timestamp.slice(0, 10),
        digest: hash(m.content),
        text,
      });
    }
    if (rows.length) appendFileSync(path, JSON.stringify(rows) + "\n");
  }
  let k = 0;
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      while (k < eligible.length) {
        const t = eligible[k++];
        try {
          await read(t);
        } catch {
          stats.failed++;
        }
      }
    }),
  );
  console.error(JSON.stringify(stats));
  if (stats.failed) process.exitCode = 1;
}
await Promise.all(Object.keys(config.guildConfig).map(scan));
