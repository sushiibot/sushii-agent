// Hands work to the owner's local T3 Code daemon. Registry-gated on isOwner (never `authorized`): the
// local agent runs with full access on the owner's machine, so a team-trusted member must not reach it.
import type { ToolEntry, ToolContext, ToolDefinition } from "../../contracts.ts";
import { resolvePrincipal } from "../../../orchestration/principals.ts";
import { buildLocalPrompt, getLocalDispatchHub } from "../../../localDispatch/hub.ts";

const MAX_TITLE = 80;

function requireOwner(ctx: ToolContext): string | undefined {
  const resolved = ctx.owner?.userId ? resolvePrincipal(ctx.space.surface, ctx.owner.userId) : undefined;
  return resolved?.isOwner ? undefined : "This tool is owner-only.";
}

function projectList(): string {
  const projects = getLocalDispatchHub()?.projects() ?? [];
  if (projects.length === 0) return "(none known yet: the local daemon hasn't connected)";
  return projects.map((p) => (p.about ? `${p.name}: ${p.about}` : p.name)).join("\n");
}

export const dispatchLocalTaskEntry: ToolEntry<"discord"> = {
  name: "dispatch_local_task",
  get definition(): ToolDefinition {
    return {
      name: "dispatch_local_task",
      description: [
        "Hand a task to the owner's local coding agent (T3 Code on their machine), which investigates and fixes it",
        "with full access to their repos and infrastructure. Use it when the owner asks you to send something off to",
        "be fixed or looked at (\"fix this\", \"look into this\", \"send this to local\"). Don't investigate yourself",
        "first; package the request and dispatch it. The result is posted back to this thread when the run ends.",
        "The owner must approve the exact task via Discord DM before it can run. Never retry without a new request.",
        "",
        "Projects:",
        projectList(),
      ].join("\n"),
      parameters: {
        type: "object",
        properties: {
          project: { type: "string", description: "Exact project name from the list." },
          title: { type: "string", description: `Short task title, at most ${MAX_TITLE} characters.` },
          instructions: {
            type: "string",
            description: "The owner's request, written out in full so it stands alone (the local agent sees nothing else from this conversation).",
          },
          context: {
            type: "string",
            description: "Verbatim material the request refers to: the notification or error text, log lines, links. Copy it, don't summarize it.",
          },
        },
        required: ["project", "title", "instructions"],
      },
    };
  },
  requiresHosts: ["discord"],
  async execute(input, ctx) {
    const denied = requireOwner(ctx);
    if (denied) return { content: denied };
    const hub = getLocalDispatchHub();
    if (!hub) return { content: "Local dispatch isn't configured." };
    if (!ctx.owner || ctx.owner.surface !== "discord" || ctx.space.surface !== "discord" ||
        ctx.conversation?.surface !== "discord" || ctx.conversation.spaceId !== ctx.space.spaceId) {
      return { content: "Local dispatch requires the owner's Discord conversation." };
    }
    const ownerId = ctx.owner.userId;
    const conversationId = ctx.conversation.conversationId;

    const project = String(input.project ?? "");
    const known = hub.projects();
    if (!known.some((p) => p.name === project)) {
      return { content: `Unknown project "${project}". Valid projects:\n${projectList()}` };
    }
    const title = String(input.title ?? "").trim().slice(0, MAX_TITLE) || "Local task";
    if (typeof input.instructions !== "string" || !input.instructions.trim()) {
      return { content: "Local dispatch requires non-empty instructions." };
    }
    const prompt = buildLocalPrompt({
      instructions: input.instructions,
      context: typeof input.context === "string" ? input.context : undefined,
      surfaceLabel: "Discord",
    });

    // Only the immutable strings shown to the owner may flow into the durable queue. A
    // missing host, closed DM, timeout, cancelled turn or changed owner must fail closed.
    const declined = { content: "Local task not approved. Nothing was queued. Do not retry without a new owner request." };
    if (ctx.abortSignal?.aborted || !ctx.discord.confirmLocalTask) return declined;
    try {
      const approved = await ctx.discord.confirmLocalTask({
        ownerId, conversationId, project, title, prompt, signal: ctx.abortSignal,
      });
      if (approved !== true || ctx.abortSignal?.aborted || !resolvePrincipal("discord", ownerId)?.isOwner) return declined;
    } catch {
      return { content: "Could not confirm the task in Discord DMs. Nothing was queued. Do not retry without a new owner request." };
    }

    const { task, delivered } = hub.dispatch({
      project,
      title,
      prompt,
      originSurface: "discord",
      originConversationId: conversationId,
      createdBy: ownerId,
    });
    return {
      content: delivered
        ? `Dispatched "${title}" to ${project} (task ${task.id.slice(0, 8)}). The local agent is starting; its result will be posted in this thread.`
        : `Queued "${title}" for ${project} (task ${task.id.slice(0, 8)}). The local machine is offline; it starts when the daemon reconnects, and the result will be posted in this thread.`,
    };
  },
};

export const LOCAL_DISPATCH_TOOL_ENTRIES: ToolEntry<"discord">[] = [dispatchLocalTaskEntry];
