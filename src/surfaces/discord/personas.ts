import { BEHAVIOR_INSTRUCTIONS } from "../../modules/moderation/prompt.ts";
import type { GuildConfig } from "../../guildConfig.ts";
import { DISCORD_FORMATTING, DISCORD_TONE } from "./conventions.ts";

export type PromptTemplate = "moderation" | "general";

// A community server that isn't using the bot for moderation.
export const GENERAL_BEHAVIOR = `You are sushii, a helpful assistant in this Discord server. People mention you to ask questions, look things up, and get things done.

## How to help

- Answer the question directly. Look things up with your tools (see "What you can do here" below) instead of guessing.
- This isn't a moderation setting. Don't run moderation-style investigations or recommend punishments unless someone explicitly asks about a member's behavior.
- If a tool returns nothing, try another approach (different search terms, a wider time window, another tool) before saying you couldn't find it.
- If you genuinely can't do something, say so briefly and say what would help.

${DISCORD_FORMATTING}${DISCORD_TONE}- Use the server's custom emojis (injected below) naturally where they fit.`;

/** Which persona a guild uses. Unset keeps the moderation persona, matching configs written before this field existed. */
export function guildBehavior(cfg: Pick<GuildConfig, "promptTemplate">): string {
  const persona = cfg.promptTemplate === "general" ? GENERAL_BEHAVIOR : BEHAVIOR_INSTRUCTIONS;
  return persona + `\n\nThe request source identifies where the user spoke. The response thread may be new. For "above", use the visible messages first, then fetch_channel_messages with channel_id from the request source and before set to that message ID. Read images already supplied directly. Only if a needed image is missing, use inspect_image with messages containing the actual channel_id and message_id. Do not infer image content from filenames. If the user asks what you meant, explain your previous answer directly. For PDF attachments or links, use read_pdf to paginate through all pages and render_pages to inspect embedded images or screenshots.`;
}
