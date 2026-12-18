import type { ModelMessage } from "ai";
import type { Compactor, CompactionOutcome } from "../contracts.ts";

export interface SummarizeFoldOptions {
  /** Return null on failure so the original transcript stays available for a later retry. */
  summarize: (messages: ModelMessage[]) => Promise<string | null>;
  /** Maximum turns kept verbatim. Large turns may leave room for fewer. */
  tailTurns?: number;
  /** Fold when estimated tokens reach `contextLimit * ratio`. Default sits below the 0.85 force-wrap. */
  ratio?: number;
}

/** Fold only whole turns to keep assistant tool calls paired with their results. Always keep the
 *  latest turn, even when that turn alone exceeds the budget. */
export function createSummarizeFoldCompactor(opts: SummarizeFoldOptions): Compactor {
  const tailTurns = Math.max(1, Math.floor(opts.tailTurns ?? 10));
  const ratio = opts.ratio ?? 0.6;

  return {
    async maybeCompact({ messages, contextLimit }): Promise<CompactionOutcome> {
      const unchanged = { messages, compacted: false, factCandidates: [] };
      // Estimate four chars/token. Measure each message once, including its array separator.
      const threshold = contextLimit * ratio * 4;
      const starts: { index: number; offset: number }[] = [];
      let chars = 1;
      for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        if (message.role === "user") starts.push({ index: i, offset: chars });
        chars += JSON.stringify(message).length + 1;
      }
      // A leading system summary alone is never a reason to summarize again.
      if (chars < threshold || starts.length < 2) return unchanged;

      // Leave headroom for the summary and new turns to avoid folding again immediately.
      let firstKept = starts.length - 1;
      while (firstKept > Math.max(1, starts.length - tailTurns)) {
        if (chars - starts[firstKept - 1].offset > threshold * 0.75) break;
        firstKept--;
      }

      const { index, offset } = starts[firstKept];
      const summary = (await opts.summarize(messages.slice(0, index)))?.trim();
      if (!summary) return unchanged;
      const note: ModelMessage = { role: "system", content: summary };
      // Never spend more context or discard detail for a fold that didn't save space.
      if (JSON.stringify(note).length + 1 >= offset - 1) return unchanged;
      return {
        messages: [note, ...messages.slice(index)],
        compacted: true,
        factCandidates: [],
      };
    },
  };
}
