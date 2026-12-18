import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags, PermissionFlagsBits,
  type ButtonInteraction, type Client, type Message, type ThreadChannel,
} from "discord.js";
import { config } from "../../config.ts";
import type { SpaceMemoryStore } from "../../core/contracts.ts";
import { REQUEST, automaticSafe, eligibleTitle, explicitFact, hasSignals, reviewDiscussion, type Evidence } from "../../core/memory/dream.ts";
import { isHistoricalTitle, sharedKey } from "../../core/memory/notebook.ts";
import { DAY_MS } from "../../db/retention.ts";
import { getLogger } from "../../logger.ts";

const logger = getLogger("notebook/dream");
const QUIET = 20 * 60_000;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const UNDO_PREFIX = "note-undo:";
type Candidate = { guild_id: string; thread_id: string; first_message: string; last_message: string };
type Change = { title: string; before: string | null; after: string; sources: string[] };
type Undo = { guild_id: string; title: string; previous: string | null; saved_hash: string };

function mayShare(thread: ThreadChannel): boolean {
  const roles = config.guildConfig[thread.guildId]?.allowedRoles;
  const channel = thread.parent;
  // A decision must already be visible to the whole configured audience.
  return !!roles?.length && !!channel && thread.type !== ChannelType.PrivateThread && !thread.archived &&
    roles.every(id => thread.guild.roles.cache.has(id) &&
      channel.permissionsFor(id)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]));
}

async function moderator(thread: ThreadChannel, userId: string): Promise<boolean> {
  const member = await thread.guild.members.fetch({ user: userId, force: true });
  return !member.user.bot && !!config.guildConfig[thread.guildId]?.allowedRoles.some(id => member.roles.cache.has(id));
}

export function queueDiscussion(db: Database, message: Message, addressed = false): void {
  if (!message.guildId || !message.channel.isThread() || message.author.bot || message.webhookId ||
      !config.guildConfig[message.guildId]?.allowedRoles.some(id => message.member?.roles.cache.has(id))) return;
  if (!addressed && !db.query("SELECT 1 FROM conversations WHERE guild_id=? AND thread_id=?").get(message.guildId, message.channelId)) return;
  // Only pointers, no additional copy of messages. A completed batch cannot be replayed by later chatter.
  const now = Date.now();
  db.run(`INSERT INTO memory_candidates(guild_id,thread_id,first_message,last_message,updated_at,next_attempt)
    VALUES(?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET
    last_message=excluded.last_message,updated_at=excluded.updated_at,next_attempt=excluded.next_attempt`,
    [message.guildId, message.channelId, message.id, message.id, now, now + QUIET]);
}

function current(db: Database, row: Candidate) {
  return !!db.query("SELECT 1 FROM memory_candidates WHERE guild_id=? AND thread_id=? AND last_message=?")
    .get(row.guild_id, row.thread_id, row.last_message);
}

export function undoNote(db: Database, store: SpaceMemoryStore, id: string, guild: string, thread: string, notice: string): boolean {
  const row = db.query<Undo, [string,string,string,string,number]>(
    "SELECT * FROM memory_undo WHERE id=? AND guild_id=? AND thread_id=? AND notice_id=? AND created_at>?")
    .get(id, guild, thread, notice, Date.now() - DAY_MS);
  if (!row) return false;
  const key = sharedKey("discord", guild);
  const note = store.read(key, row.title);
  if (!note || hash(note.content) !== row.saved_hash) return false;
  if (row.previous === null ? !store.delete(key, row.title) : "error" in store.upsert(key, row.title, row.previous)) return false;
  db.run("DELETE FROM memory_undo WHERE guild_id=? AND title=?", [guild, row.title]);
  return true;
}

export async function handleUndo(db: Database, store: SpaceMemoryStore, button: ButtonInteraction): Promise<void> {
  await button.deferReply({ flags: MessageFlags.Ephemeral });
  const thread = button.channel;
  if (!thread?.isThread() || !await moderator(thread, button.user.id).catch(() => false)) {
    await button.editReply("Only a current moderator can undo this change.");
    return;
  }
  const restored = undoNote(db, store, button.customId.slice(UNDO_PREFIX.length), thread.guildId, thread.id, button.message.id);
  await button.editReply(restored ? "Undone." : "This edit expired or the note changed. Nothing was overwritten.");
  if (restored) await button.message.edit({ content: "Server memory change undone.", components: [] });
}

// Post a bound undo control before changing Markdown. A failed send leaves the notebook alone.
export async function publishNote(db: Database, store: SpaceMemoryStore, thread: ThreadChannel, change: Change,
    stillValid: () => boolean): Promise<boolean> {
  const key = sharedKey("discord", thread.guildId);
  const { title, before, after, sources } = change;
  const content = after + "\nSources: " + sources.join(" ");
  if (content.length > 900 || !eligibleTitle(title) || !automaticSafe(after) || !stillValid()) return false;
  const id = randomUUID();
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(UNDO_PREFIX + id).setStyle(ButtonStyle.Secondary).setLabel("Undo · 24h"));
  const links = sources.map((s, i) => `[Source ${i+1}](https://discord.com/channels/${thread.guildId}/${s.slice(4)})`).join(" · ");
  const notice = await thread.send({
    content: `🧠 Saving a shared server note · ${links}\n\`\`\`\n${title}\n${after}\n\`\`\``,
    components: [buttons], allowedMentions: { parse: [] },
  });
  let saved = false;
  try {
    if (!stillValid() || (store.read(key, title)?.content ?? null) !== before) return false;
    db.run("INSERT INTO memory_undo(id,guild_id,thread_id,notice_id,title,previous,saved_hash,created_at) VALUES(?,?,?,?,?,?,?,?)",
      [id, thread.guildId, thread.id, notice.id, title, before, hash(content), Date.now()]);
    const result = store.upsert(key, title, content);
    if ("error" in result) return false;
    saved = true;
    db.run("DELETE FROM memory_undo WHERE guild_id=? AND title=? AND id<>?", [thread.guildId, title, id]);

    return true;
  } finally {
    if (!saved) db.run("DELETE FROM memory_undo WHERE id=?", [id]);
    await notice.edit(saved
      ? { content: `🧠 Remembered for this server · ${links}\n\`\`\`\n${title}\n${after}\n\`\`\``, allowedMentions: { parse: [] } }
      : { content: "Note was not saved. The source or notebook changed.", components: [] }).catch(() => {});
  }
}

export async function saveRequested(db: Database, store: SpaceMemoryStore, thread: ThreadChannel, source: Message,
    title: string, before: string | null, signal?: AbortSignal): Promise<boolean> {
  if (source.guildId !== thread.guildId || !mayShare(thread) || source.author.bot || source.webhookId || signal?.aborted) return false;
  const fresh = await source.channel.messages.fetch({ message: source.id, force: true });
  if (fresh.content !== source.content || fresh.author.id !== source.author.id) return false;
  const after = explicitFact(fresh.content.replace(new RegExp(`<@!?${source.client.user.id}>`, "g"), "").trim());
  if (!after || !await moderator(thread, fresh.author.id) || signal?.aborted) return false;
  return publishNote(db, store, thread, { title, before, after, sources: [`msg:${source.channelId}/${source.id}`] }, () => !signal?.aborted);
}

async function evidence(thread: ThreadChannel, row: Candidate): Promise<Evidence[]> {
  const messages = await thread.messages.fetch({ limit: 30 });
  const mention = new RegExp(`<@!?${thread.client.user.id}>`, "g");
  const batch = [...messages.values()].map(m => ({ id: m.id, author: m.author, webhookId: m.webhookId,
    createdTimestamp: m.createdTimestamp, content: m.content.replace(mention, "").trim() })).filter(m => !m.author.bot && BigInt(m.id) >= BigInt(row.first_message))
    .sort((a,b) => a.createdTimestamp - b.createdTimestamp);
  // A missing start, deleted endpoint or clipped discussion is not sufficient evidence.
  if (!batch.length || batch[0].id !== row.first_message || batch.at(-1)?.id !== row.last_message ||
      batch.some(m => m.webhookId || m.createdTimestamp <= Date.now()-DAY_MS || !m.content || REQUEST.test(m.content) || m.content.length > 600 ||
        /<@!?\d+>|^>|\b(?:case\s*#?\d+|password|token|secret|private|confidential|forget)\b/i.test(m.content))) return [];
  const speakers = [...new Set(batch.map(m => m.author.id))];
  if (speakers.length < 2 || speakers.length > 8) return [];
  for (const id of speakers) if (!await moderator(thread, id)) return [];
  return batch.map(m => ({ id: m.id, author: m.author.id, text: m.content.trim() }));
}

export async function dream(db: Database, client: Client<true>, store: SpaceMemoryStore,
    review = reviewDiscussion): Promise<void> {
  const now = Date.now();
  const due = db.query<Candidate, [number,number]>(`SELECT * FROM memory_candidates WHERE next_attempt<=? AND updated_at>?
    ORDER BY next_attempt LIMIT 8`).all(now, now - DAY_MS);
  for (const row of due) {
    if (!db.run("UPDATE memory_candidates SET next_attempt=? WHERE thread_id=? AND last_message=? AND next_attempt<=?",
      [now + 60*60_000, row.thread_id, row.last_message, now]).changes) continue;
    try {
      const run = async () => {
        if (!config.guildConfig[row.guild_id]) return;
        const thread = await client.channels.fetch(row.thread_id, { force: true });
        if (!thread?.isThread() || thread.guildId !== row.guild_id || !mayShare(thread)) return;
        const rows = await evidence(thread, row);
        if (!hasSignals(rows)) return;
        const key = sharedKey("discord", thread.guildId);
        const titles = store.listTitles(key);
        const active = titles.filter(t => !isHistoricalTitle(t));
        const related = store.search(key, rows.map(r => r.text).join(" "), 5 + titles.length - active.length)
          .filter(n => !isHistoricalTitle(n.title)).slice(0, 5)
          .map(n => n.title + " — " + n.content.split("\nSources:")[0].slice(0, 900));
        const plan = await review(rows, [...active, ...related]);
        if (!plan || titles.some(t => t.toLowerCase() === plan.title.toLowerCase()) || !current(db, row)) return;
        const duplicate = store.search(key, plan.content, 5).some(note => note.content.split("\nSources:")[0] === plan.content);
        if (duplicate || JSON.stringify(await evidence(thread, row)) !== JSON.stringify(rows)) return;
        const saved = await publishNote(db, store, thread, { title: plan.title, after: plan.content, before: null,
          sources: plan.sources.map(s => `msg:${thread.id}/${s.id}`) }, () => current(db, row) && mayShare(thread));
        if (saved) logger.info({ model: config.dreamModel }, "Dream saved shared workflow");
      };
      await run();
      db.run("DELETE FROM memory_candidates WHERE thread_id=? AND last_message=?", [row.thread_id,row.last_message]);
    } catch {
      logger.warn("Dream review failed, retry scheduled");
    }
  }
}

export function startDreams(db: Database, client: Client<true>, store: SpaceMemoryStore): void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await dream(db, client, store); }
    catch { logger.warn("Dream sweep failed"); }
    finally { busy = false; }
  };
  logger.info({ model: config.dreamModel }, "Shared notebook dreaming enabled");
  void tick();
  setInterval(tick, 15*60_000).unref();
}
