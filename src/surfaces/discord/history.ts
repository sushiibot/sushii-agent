import type { Message } from "discord.js";
import { buildMessageContent } from "../../utils/flattenMessage.ts";

// Keep the most recent visible messages, with a cursor for fetching earlier ones.
// Discord may return metadata and blank content when Message Content is disabled.
export interface HistoryLine {
  id: string;
  channelId: string;
  authorId: string;
  username: string;
  bot: boolean;
  createdTimestamp: number;
  text: string;
}

export function formatHistory(lines: HistoryLine[], maxChars = 8000): string {
  const kept: string[] = [];
  let remaining = maxChars;
  for (const m of [...lines].sort((a, b) => b.createdTimestamp - a.createdTimestamp || b.id.localeCompare(a.id))) {
    if (!m.text.trim() || m.text === "[empty message]") continue;
    const line = `msg:${m.channelId}/${m.id} t:${Math.floor(m.createdTimestamp / 1000)}:R u:${m.authorId} (${m.username}${m.bot ? " [bot]" : ""}): ${m.text}`;
    if (line.length > remaining) {
      if (!kept.length) kept.push(line.slice(0, maxChars - 1) + "…");
      break;
    }
    kept.push(line);
    remaining -= line.length + 1;
  }
  return kept.reverse().join("\n");
}

export function referencesPriorMessages(text: string): boolean {
  return /\b(above|previous|earlier|summarize|thoughts|tl;?dr|what happened|what led up|last (?:message|reply|answer)|what (?:does|did) (?:this|that|it) mean|what do you mean|explain (?:this|that|it))\b/i.test(text);
}

export function historyLine(m: Message) {
  return {
    id: m.id, channelId: m.channelId, authorId: m.author.id, username: m.author.username,
    bot: m.author.bot, createdTimestamp: m.createdTimestamp, text: buildMessageContent(m),
  };
}

export async function recentContext(message: Message, limit: number, onUnavailable: () => void): Promise<string> {
  // Use the source channel and exclude this trigger and later messages. A new thread
  // starts in the parent channel, so its own history cannot answer "what's above?".
  try {
    const fetched = await message.channel.messages.fetch({ before: message.id, limit });
    const lines = [...fetched.values()].map(historyLine);
    if (!message.channel.isThread() || message.channel.id === message.id) return formatHistory(lines);
    const threadId = message.channel.id;
    // A message-backed thread can contain a blank placeholder with the starter ID.
    let starter = lines.find(m => m.id === threadId && m.text !== "[empty message]");
    if (!starter) {
      const source = await message.channel.fetchStarterMessage({ force: true }).catch(() => null);
      if (source && source.createdTimestamp < message.createdTimestamp) starter = historyLine(source);
    }
    const opening = starter && formatHistory([starter], 1600);
    if (!opening) return formatHistory(lines);
    const recent = formatHistory(lines.filter(m => m.id !== threadId), 8000 - opening.length - 1);
    return recent ? opening + "\n" + recent : opening;
  } catch {
    onUnavailable();
    return "";
  }
}
