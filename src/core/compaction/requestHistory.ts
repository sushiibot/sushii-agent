import type { ModelMessage } from "ai";

/** Rendered pages are vision tokens. Their base64 encoding never enters the text context. */
export function messageBudgetChars(message: ModelMessage): number {
  if (message.role !== "user" || !Array.isArray(message.content)) return JSON.stringify(message).length + 1;
  const text = message.content.filter(part => part.type !== "image");
  return JSON.stringify({ ...message, content: text }).length + 1 + (message.content.length - text.length) * 4000;
}

/** Last line of defense when folding is unavailable or a tool batch is unexpectedly large.
 * Only the request view is trimmed. Retain whole turns so calls stay paired with results. */
export function requestHistory(messages: ModelMessage[], charBudget: number): ModelMessage[] {
  let start = messages.length;
  let size = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    size += messageBudgetChars(message);
    if (size > charBudget && start < messages.length) {
      return [
        { role: "system", content: "Older turns were omitted for space. Check available history before drawing conclusions about them." },
        ...messages.slice(start),
      ];
    }
    // A user-role image injected by inspect_image is part of the current tool turn.
    if (message.role === "user" && typeof message.content === "string") start = i;
  }
  return messages;
}

export function boundedToolOutput(value: string, budget: number): string {
  if (value.length <= budget) return value;
  const note = "\n[Result truncated. Narrow the query or paginate for more.]";
  return value.slice(0, Math.max(0, budget - note.length)) + note;
}
