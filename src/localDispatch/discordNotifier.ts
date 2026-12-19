import type { Client } from "discord.js";
import { getLogger } from "../logger.ts";
import type { TaskNotifier } from "./hub.ts";
import type { LocalTask } from "./store.ts";

const log = getLogger("localDispatch");
const MAX_MESSAGE = 2000;

const HEADINGS: Record<string, string> = {
  completed: "✅ Local task finished",
  failed: "❌ Local task failed",
  needs_input: "❓ Local task needs your input (answer in T3 Code)",
};

export function formatTaskResult(task: LocalTask): string {
  const heading = `${HEADINGS[task.status] ?? `Local task ${task.status}`}: **${task.title}** (\`${task.project}\`)`;
  const footer = `-# Task \`${task.id.slice(0, 8)}\``;
  const room = MAX_MESSAGE - heading.length - footer.length - 4;
  let body = (task.result ?? "").trim() || (task.status === "needs_input" ? "Continue on your desktop." : "Check T3 Code for details.");
  if (body.length > room) body = `${body.slice(0, room - 1)}…`;
  return [heading, body, footer].filter(Boolean).join("\n");
}

export function discordTaskNotifier(client: Client<true>): TaskNotifier {
  return async (task) => {
    if (task.originSurface !== "discord") {
      log.warn({ taskId: task.id, surface: task.originSurface }, "local dispatch: no result post-back for this surface");
      return;
    }
    const channel = await client.channels.fetch(task.originConversationId);
    if (!channel?.isSendable()) throw new Error(`channel ${task.originConversationId} is not sendable`);
    await channel.send({ content: formatTaskResult(task), allowedMentions: { parse: [] } });
  };
}
