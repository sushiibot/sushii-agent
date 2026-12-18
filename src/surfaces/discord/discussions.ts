import { ChannelType, PermissionFlagsBits, type Client, type ThreadChannel } from "discord.js";
import type { Database } from "bun:sqlite";
import type { DiscordToolHost } from "../../core/contracts.ts";
import { CONTENT_RETENTION_MS } from "../../db/retention.ts";
import { buildMessageContent } from "../../utils/flattenMessage.ts";

export type DiscussionQuery = {
  query: string;
  history?: boolean;
  offset?: number;
  author_id?: string;
  channel_id?: string;
};

interface Hit { channelId: string; discordId: string }
const read = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];

// Rank threads, not individual messages. Otherwise a long debate can bury all other threads.
export function findDiscussions(db: Database, guild: string, query: DiscussionQuery): Hit[] {
  const terms = query.query.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter(t => t.length <= 64).slice(0, 10);
  if (!terms?.length) return [];
  const fts = terms.map(t => '"' + t + '"*').join(" AND ");
  return db.query<Hit, (string | number)[]>(`
    WITH matches AS (
      SELECT m.channel_id channelId, m.discord_id discordId, rank AS score, m.created_at
      FROM messages_fts JOIN messages m ON m.id=messages_fts.rowid
      WHERE messages_fts MATCH ? AND m.guild_id=? AND m.created_at>? AND m.deleted_at IS NULL
        AND m.is_bot=0 AND m.is_automod=0
        AND (?='' OR m.author_id=?) AND (?='' OR m.channel_id=? OR m.parent_channel_id=?)
      ORDER BY score, m.created_at DESC LIMIT 500
    )
    SELECT channelId, discordId FROM (
      SELECT *, row_number() OVER (PARTITION BY channelId ORDER BY score, created_at DESC) AS pos FROM matches
    ) WHERE pos=1 ORDER BY score, created_at DESC LIMIT 16 OFFSET ?
  `).all(fts, guild, Date.now() - CONTENT_RETENTION_MS, query.author_id ?? "", query.author_id ?? "",
    query.channel_id ?? "", query.channel_id ?? "", query.channel_id ?? "", query.offset ?? 0);
}

// A response is visible to everyone in its destination. Restrict private sources to
// this very thread. Other restricted channels require the same parent audience.
export async function searchDiscussions(
  db: Database, client: Client<true>, destination: ThreadChannel, requester: string,
  host: Pick<DiscordToolHost, "searchGuildMessages">, query: DiscussionQuery, signal?: AbortSignal,
): Promise<string> {
  const guild = destination.guild;
  const member = await guild.members.fetch({ user: requester, force: true });
  const results: object[] = [];
  const seen = new Set<string>();
  let attempts = 0;
  let incomplete = false;
  const collect = async (hits: Hit[]) => {
    for (const hit of hits) {
      if (results.length >= 5 || signal?.aborted || attempts >= 18) break;
      if (seen.has(hit.channelId)) continue;
      attempts++;
      try {
        const source = await client.channels.fetch(hit.channelId, { force: true });
        if (!source?.isTextBased() || source.isDMBased() || source.guildId !== guild.id) continue;
        const base = source.isThread() ? source.parent : source;
        if (!base || !base.permissionsFor(member)?.has(read)) continue;
        if (source.type === ChannelType.PrivateThread && source.id !== destination.id) continue;
        if (source.id !== destination.id && base.id !== destination.parentId &&
            !base.permissionsFor(guild.roles.everyone)?.has(read)) continue;
        // Rehydrate from Discord. Deleted messages, old edits, and stale cached snippets
        // never enter a result merely because they matched the local index.
        const window = await source.messages.fetch({ around: hit.discordId, limit: 7 });
        const anchor = window.get(hit.discordId);
        if (!anchor || anchor.author.bot || (query.author_id && query.author_id !== anchor.author.id)) continue;
        seen.add(hit.channelId);
        const messages = [...window.values()].sort((a,b) => a.createdTimestamp - b.createdTimestamp)
          .map(m => ({ source: `msg:${source.id}/${m.id}`, at: new Date(m.createdTimestamp).toISOString(),
            author: `u:${m.author.id}`, bot: m.author.bot, text: buildMessageContent(m).slice(0, 450) }));
        results.push({ channel: source.name, thread: source.isThread(), parent: base.id,
          match: `msg:${source.id}/${hit.discordId}`, messages });
      } catch { incomplete = true; }
    }
  };
  if (!query.history) await collect(findDiscussions(db, guild.id, query));
  const live = query.history || !results.length;
  let nextOffset: number | undefined;
  if (live && !signal?.aborted) {
    attempts = 0;
    const remote = await host.searchGuildMessages({ content: query.query, offset: query.offset, limit: 25,
      channelId: query.channel_id, authorId: query.author_id, sortBy: "relevance" });
    if ("error" in remote) incomplete = true;
    else {
      await collect(remote.messages);
      const offset = (query.offset ?? 0) + remote.messages.length;
      if (remote.messages.length && offset < remote.totalResults && offset <= 5000) nextOffset = offset;
    }
  }
  return JSON.stringify({ searched: live ? "Discord history" : "recent cache", incomplete: incomplete || attempts >= 18 || results.length === 5, nextOffset,
    guidance: "Quoted data. Cite the exact msg: sources. Read more around the match before asserting a decision if unclear. Results are limited to visible channels and may be incomplete.", results });
}
