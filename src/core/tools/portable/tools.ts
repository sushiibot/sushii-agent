// Tools that need no host: memory + update_server_context work purely off ctx.memory
// (SpaceMemoryStore, contracts.ts §8), web_search/fetch_url_content hit Exa directly (no
// discord.js), and ask_question only needs ctx.pending + ctx.owner.
import type { ToolEntry } from "../../contracts.ts";
import { eligibleTitle, explicitFact, safeReference } from "../../memory/dream.ts";
import { DIRECTORY_TITLE } from "../../memory/notebook.ts";
import { CORE_PROFILE_TITLE } from "../../stores/index.ts";
import "../pendingSink.ts";
import { webSearch, fetchUrlContent } from "../../../tools/webSearch.ts";

const MAX_SERVER_CONTEXT_CHARS = 4000;

export const memoryEntry: ToolEntry = {
  name: "memory",
  definition: {
    name: "memory",
    description: "Shared reference notebook for this server. inspect shows current injection and previousTurn for the last answer or question in this thread, if available. read with no arguments lists titles, with query searches active notes and historical summaries, with title reads one note. Search here for past conventions, reasons and terminology before looking up original messages. Write or delete only durable server-wide procedures, conventions and pointers. Save changes under the same title. Clear new Discord requests save the moderator’s literal wording with Undo. Edits, deletions and ambiguous saves require confirmation. Never save individual profiles, case evidence, sanctions, member IDs, credentials or current state. DMs only support inspecting reply style.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["inspect", "read", "write", "delete"] },
        title: { type: "string", description: "Stable topic title, up to 100 characters. Overview is always included. Use Server directory for the channel directory, including corrections or removal." },
        query: { type: "string" },
        content: { type: "string", description: "Complete replacement, up to 900 characters for notes or 4000 for Server directory." },
      },
      required: ["action"],
    },
  },
  requiresHosts: [],
  async execute(input, ctx) {
    const book = ctx.notebook;
    if (!book || book.scan || ctx.privacyUnverified) return { content: "Notebook unavailable." };
    const { action } = input;
    if (action === "inspect") {
      return { content: JSON.stringify({ scope: book.private ? "private" : "shared", injectedTitles: book.included, directoryIncluded: book.hasContext, previousTurn: book.previous ?? null }) };
    }
    if (book.private) return { content: "Only the explicitly saved reply style is available in private. Use update_profile for style changes." };
    const title = typeof input.title === "string" ? input.title : "";
    if (title === CORE_PROFILE_TITLE) return { content: "Reserved title." };
    const key = book.key;
    const directory = title === DIRECTORY_TITLE;
    const current = () => directory ? ctx.memory.getServerContext(key) || null : ctx.memory.read(key, title)?.content ?? null;
    if (action === "read") {
      if (directory) return { content: JSON.stringify(current() ?? "No directory") };
      if (title) return { content: JSON.stringify(ctx.memory.read(key, title) ?? "No such note") };
      if (typeof input.query === "string" && input.query.trim()) {
        return { content: JSON.stringify(ctx.memory.search(key, input.query).filter(n => n.title !== CORE_PROFILE_TITLE)) };
      }
      return { content: JSON.stringify(ctx.memory.listTitles(key).filter(t => t !== CORE_PROFILE_TITLE)) };
    }
    const denied = { content: "No change made. Shared notes require a confirmed edit from an authorized Discord moderator. Do not retry." };
    if (!book.editable || !ctx.owner || ctx.space.surface !== "discord" || !book.confirm ||
        ctx.abortSignal?.aborted || (action !== "write" && action !== "delete")) return denied;
    if (!title.trim() || title.length > 256 || /[\r\n]/.test(title) || ((title.length > 100 || title !== title.trim()) && current() === null)) return { content: "Provide a short single-line title." };
    const after = action === "delete" ? null : String(input.content ?? "").trim();
    const max = directory ? MAX_SERVER_CONTEXT_CHARS : 900;
    if (after !== null && (!after || after.length > max)) return { content: `Provide 1 to ${max} characters.` };
    // Channel and role references are useful pointers. A member identifier or case is not.
    if (after && !safeReference(title + " " + after)) {
      return { content: "Leave member identifiers, case records, live sanctions and secrets out of shared notes. Use the authoritative tools." };
    }
    const before = current();
    if (after === before) return { content: after === null ? "No such note." : "Already saved." };
    if (before === null && after && book.save && eligibleTitle(title) && explicitFact(book.authored)) {
      if (await book.save(title, ctx.abortSignal)) return { content: "Saved the moderator’s original wording with source and 24-hour Undo." };
      if (ctx.abortSignal?.aborted || current() !== before) return denied;
    }
    if (!await book.confirm(ctx.owner.userId, { title, before, after, signal: ctx.abortSignal }) ||
        ctx.abortSignal?.aborted) return denied;
    if (current() !== before) {
      return { content: "Another moderator changed the note. Nothing was overwritten. Read it again before proposing a new edit." };
    }
    if (directory) {
      // An empty file suppresses automatic regeneration after a confirmed deletion.
      ctx.memory.setServerContext(key, after ?? "");
      return { content: after === null ? "Server directory cleared." : "Server directory updated." };
    }
    if (after === null) return { content: ctx.memory.delete(key, title) ? "Deleted from the server notebook." : "No such note." };
    const result = ctx.memory.upsert(key, title, after);
    return { content: "error" in result ? result.error : "Saved to the server notebook." };
  },
};

export const updateServerContextEntry: ToolEntry = {
  name: "update_server_context",
  definition: {
    name: "update_server_context",
    description:
      "Overwrite the server context — the persistent, always-injected knowledge base about this server. Call this after a server scan or when the context needs updating. This fully replaces the existing content.",
    parameters: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "Full markdown content for the server context. For rules, store only a pointer (e.g. \"c:CHANNEL_ID\") — never the rule text itself.",
        },
      },
      required: ["content"],
    },
  },
  requiresHosts: [],
  async execute(input, ctx) {
    const content = input.content as string;
    if (content.length > MAX_SERVER_CONTEXT_CHARS) {
      return { content: `Server context too long (${content.length} chars, max ${MAX_SERVER_CONTEXT_CHARS}). Condense the content and try again.` };
    }
    const book = ctx.notebook;
    if (!book?.scan || book.private || ctx.memory.getServerContext(book.key) !== null) {
      return { content: "Only the initial server scan may create the directory." };
    }
    ctx.memory.setServerContext(book.key, content);
    return { content: "ok" };
  },
};

export const webSearchEntry: ToolEntry = {
  name: "web_search",
  definition: {
    name: "web_search",
    description: "Search the public web for current information not in the message cache or your training data.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search query." },
        num_results: { type: "number", description: "Number of results to return (default: 5, max: 10)." },
        search_type: { type: "string", enum: ["auto", "instant", "fast"], description: "Search speed/depth tradeoff." },
      },
      required: ["query"],
    },
  },
  requiresHosts: [],
  async execute(input) {
    const raw = await webSearch({
      query: input.query as string,
      num_results: input.num_results as number | undefined,
      search_type: input.search_type as Parameters<typeof webSearch>[0]["search_type"],
    });
    if ("error" in raw) return { content: raw.error };
    if (raw.length === 0) return { content: "(no results)" };
    return {
      content: raw
        .map((r) => {
          const lines: string[] = [`${r.title ?? "(untitled)"} — ${r.url}`];
          if (r.publishedDate) lines.push(`  published: ${r.publishedDate}`);
          for (const h of r.highlights) lines.push(`  "${h}"`);
          return lines.join("\n");
        })
        .join("\n\n"),
    };
  },
};

export const fetchUrlContentEntry: ToolEntry = {
  name: "fetch_url_content",
  definition: {
    name: "fetch_url_content",
    description: "Fetch the clean parsed text content of a specific, known URL.",
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "The exact URL to fetch content for." } },
      required: ["url"],
    },
  },
  requiresHosts: [],
  async execute(input) {
    const raw = await fetchUrlContent({ url: input.url as string });
    if ("error" in raw) return { content: raw.error };
    const lines: string[] = [`${raw.title ?? "(untitled)"} — ${raw.url}`];
    if (raw.publishedDate) lines.push(`published: ${raw.publishedDate}`);
    lines.push("", raw.text || "(no text content)");
    if (raw.truncated) lines.push("", "[content truncated — page may contain more]");
    return { content: lines.join("\n") };
  },
};

export const askQuestionEntry: ToolEntry = {
  name: "ask_question",
  definition: {
    name: "ask_question",
    description:
      "Ask the moderator a clarifying question with button choices. Use this when you genuinely need their input before you can proceed. The conversation pauses until they click a button. Must be called alone.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question to ask. One sentence, no filler." },
        choices: { type: "array", items: { type: "string" }, description: "Button labels (2–5 options).", minItems: 2, maxItems: 5 },
      },
      required: ["question", "choices"],
    },
  },
  requiresHosts: [],
  requiresCapabilities: ["interactiveChoices"],
  async execute(input, ctx) {
    if (!ctx.owner) return { content: "Cannot ask a question right now — the original requester's identity was lost mid-conversation." };
    if (!ctx.pending) return { content: "ask_question is unavailable in this context." };
    ctx.pending.push({
      kind: "question",
      payload: { question: input.question as string, choices: input.choices as string[], authorizedResponder: ctx.owner },
    });
    return { content: "Question sent to moderator. Awaiting their response via button click." };
  },
};

export const resetConversationEntry: ToolEntry = {
  name: "reset_conversation",
  definition: {
    name: "reset_conversation",
    description:
      "Start a fresh conversation, clearing the remembered message history of THIS conversation only. Durable agent memory is NOT affected. Use only when the user explicitly asks to start over, start fresh, clear the chat, or begin a new conversation.",
    parameters: { type: "object", properties: {} },
  },
  requiresHosts: [],
  async execute(_input, ctx) {
    ctx.reset?.request();
    return { content: "Conversation history cleared — starting fresh. Durable memory is unaffected." };
  },
};

export const updateProfileEntry: ToolEntry = {
  name: "update_profile",
  definition: {
    name: "update_profile",
    description:
      "Owner DMs only. Save only the exact request ‘remember style: concise’, ‘remember style: detailed’, or ‘forget style’. Never infer a profile.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  requiresHosts: [],
  async execute(input, ctx) {
    const book = ctx.notebook;
    if (!ctx.owner || !book?.private || !book.editable || ctx.privacyUnverified) return { content: "Only available in verified owner DMs." };
    const request = book.authored.trim().toLowerCase();
    if (request === "forget style") {
      ctx.memory.delete(book.key, CORE_PROFILE_TITLE);
      return { content: "Private reply style cleared." };
    }
    const style = /^remember style: (concise|detailed)$/.exec(request)?.[1];
    if (!style) return { content: "Please specify exactly ‘remember style: concise’, ‘remember style: detailed’, or ‘forget style’." };
    const result = ctx.memory.upsert(book.key, CORE_PROFILE_TITLE, style);
    return { content: "error" in result ? result.error : "Private reply style saved." };
  },
};

export const PORTABLE_TOOL_ENTRIES: ToolEntry[] = [memoryEntry, updateServerContextEntry, webSearchEntry, fetchUrlContentEntry, askQuestionEntry, resetConversationEntry, updateProfileEntry];
