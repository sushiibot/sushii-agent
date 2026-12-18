import type { MemoryEntry, MemoryProvider, SpaceMemoryStore } from "../contracts.ts";
import { getLogger } from "../../logger.ts";
import { renderMemoryBlock } from "./renderMemoryBlock.ts";
import { memoryBanks } from "./banks.ts";

const logger = getLogger("core/memory/local");

const DEFAULT_MAX_ITEMS = 6;
const MAX_QUERY_TERMS = 16;

// Proactive retrieval gets a whole chat message, unlike the explicit FTS search tool.
// Strip author metadata and quote individual terms so punctuation, operators and unrelated
// words in a question don't turn a valid hit into a syntax error or an impossible AND.
function recallQuery(text: string): string {
  const body = text.replace(/^\[Message from [^\n]*\]\r?\n/gm, "");
  const terms = new Set<string>();
  for (const [word] of body.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (word.length > 64) continue;
    const term = word.toLowerCase();
    if (/^(a|an|and|are|do|for|how|i|in|is|it|my|of|on|or|the|to|we|what|you)$/.test(term)) continue;
    terms.add(`"${term}"*`);
    if (terms.size === MAX_QUERY_TERMS) break;
  }
  return [...terms].join(" OR ");
}

function deriveTitle(text: string): string {
  const firstLine = text.trim().split(/\r?\n/, 1)[0] ?? "";
  const words = firstLine.split(/\s+/).filter(Boolean).slice(0, 6);
  const title = words.join(" ");
  return title.length > 0 ? title : "memory";
}

/**
 * Local-store-backed MemoryProvider. Proactive injection against today's FTS DB; the semantic
 * mnemosyne backend swaps in later behind this same interface. The bank string (from `memoryBanks`)
 * is used as the store's space key; `importance` is accepted but not persisted here.
 */
export function createLocalMemoryProvider(store: SpaceMemoryStore): MemoryProvider {
  return {
    async retrieve({ scope, query, deadlineMs, tokenBudget }) {
      // Local FTS is synchronous and fast, but never do work past the caller's deadline.
      if (deadlineMs <= 0) return null;
      const banks = memoryBanks(scope).read;
      if (banks.length === 0) return null;
      const q = recallQuery(query);
      if (q.length === 0) return null;

      const maxItems = DEFAULT_MAX_ITEMS;

      // Read each bank (the store treats the bank as its "space" key), then merge in read-bank
      // order — individual bucket first (its hits are the priority), space-general after. Dedupe by
      // `${bank}:${id}` since MemoryEntry.id is a per-store rowid that repeats across bank keys.
      const seen = new Set<string>();
      const hits: MemoryEntry[] = [];
      for (const bank of banks) {
        if (hits.length >= maxItems) break;
        let bankHits: MemoryEntry[];
        try {
          bankHits = store.search(bank, q, maxItems);
        } catch (err) {
          logger.debug({ err, bank }, "memory search failed for a bank; skipping it");
          continue;
        }
        for (const entry of bankHits) {
          const key = `${bank}:${entry.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push(entry);
          if (hits.length >= maxItems) break;
        }
      }
      return renderMemoryBlock(hits, { maxItems, tokenBudget });
    },

    async remember({ scope, text }) {
      const bank = memoryBanks(scope).write;
      if (bank === null) return;
      const content = text.trim();
      if (content.length === 0) return;
      const result = store.upsert(bank, deriveTitle(content), content);
      if ("error" in result) {
        logger.debug({ bank, error: result.error }, "memory upsert rejected; not stored");
      }
    },
  };
}
