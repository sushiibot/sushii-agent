// The user-turn framing the gateway hands the core as InboundMessage.text. Extracted as a pure,
// tested function because it is the highest-traffic string in the system and its old producer
// (bot.ts) is being deleted — see inbound.parity.test.ts for the golden. The surface owns this
// framing verbatim (the core relays it); it ports bot.ts's MessageCreate query build byte-for-byte.

const BARE_PING_FALLBACK =
  "[No message text — briefly explain the quoted message or recent conversation. If there is no clear subject, ask what the user wants help with.]";

export interface TriggerTextInput {
  botId: string;
  /** The raw Discord message content (message.content). */
  rawContent: string;
  emojiMap: Record<string, string>;
  authorUsername: string;
  authorId: string;
  /** Exact source for API lookups, distinct from the destination thread. */
  source?: { channelId: string; messageId: string; imageCount?: number; attachments: { name: string; image: boolean }[] };
  /** Reply context, already formatted ("" when none). Prepended before the wrapper. */
  replyContext: string;
  /** Lazily resolves buildMessageContent(message) — only invoked for a bare ping (text-less
   *  trigger), so a normal mention never pays the flatten cost. */
  resolveBarePing?: () => string;
}

export function buildTriggerText(input: TriggerTextInput): string {
  const botMentionRe = new RegExp(`<@!?${input.botId}>`, "g");
  const rawQuery = input.rawContent.replace(botMentionRe, "").trim();
  const isBarePing = rawQuery.length === 0;
  const emojiQuery = rawQuery.replace(/<a?:(\w+):\d+>/g, (match, name) => input.emojiMap[name] ?? match);
  const normalizedQuery = emojiQuery.replace(/https:\/\/discord\.com\/channels\/\d+\/(\d+)\/(\d+)/g, "msg:$1/$2");

  let body: string;
  if (!isBarePing) {
    body = normalizedQuery;
  } else {
    const flattened = (input.resolveBarePing?.() ?? "").replace(botMentionRe, "").trim();
    const attached = flattened && flattened !== "[empty message]" ? `${flattened}\n` : "";
    body = input.source?.imageCount
      ? `${attached}Briefly explain the attached image.`
      : `${attached}${BARE_PING_FALLBACK}`;
  }
  const source = input.source;
  const files = source?.attachments.slice(0, 10).map((a) => `${a.image ? "image" : "file"} ${JSON.stringify(a.name.slice(0, 128))}`).join(", ");
  const anchor = source ? `[Request source msg:${source.channelId}/${source.messageId}${source.imageCount ? "; images: " + source.imageCount : ""}${files ? "; attachments: " + files : ""}]\n` : "";
  return `${input.replyContext}${anchor}[Message from ${input.authorUsername} (<@${input.authorId}>)]\n${body}`;
}

/** Whether a message mentions the bot. Without MessageContent, Discord blanks role and @everyone/@here
 *  pings, so only a direct user mention carries text to answer. */
export function mentionsBot(
  mentions: { has(id: string): boolean; users: { has(id: string): boolean } },
  botId: string,
  messageContent: boolean,
): boolean {
  return messageContent ? mentions.has(botId) : mentions.users.has(botId);
}
