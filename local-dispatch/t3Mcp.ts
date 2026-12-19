import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { DispatchedTask } from "../src/localDispatch/protocol.ts";
import type { DaemonConfig, Finished } from "./daemon.ts";

type Project = DaemonConfig["projects"][string];
type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>;
const pageSchema = z.object({
  nextCursor: z.number().nullish(),
  projects: z.array(
    z.object({
      id: z.string(),
      workspaceRoot: z.string(),
      deletedAt: z.string().nullish(),
      archivedAt: z.string().nullish(),
    }),
  ),
});
export type Binding = { project: string; threadId: string; runId: string };
const outputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["summary"],
  properties: {
    summary: {
      type: "string",
      description: "Short public Discord summary. Exclude logs, credentials, session links and private data.",
    },
  },
};

export async function launchTask(
  task: DispatchedTask,
  project: Project,
  call: Call,
  binding?: Binding,
): Promise<Finished & { runId?: string }> {
  const continuing = task.continueThread !== undefined;
  if (continuing && (!binding || binding.threadId !== task.continueThread || binding.project !== task.project))
    throw Error("No matching local dispatch");
  let cursor = 0;
  let projectId: string | undefined;
  for (;;) {
    const page = pageSchema.parse(await call("t3_project_list", { cursor, limit: 100 }));
    projectId = page.projects.find((p) => !p.deletedAt && !p.archivedAt && p.workspaceRoot === project.path)?.id;
    if (projectId) break;
    if (page.nextCursor == null || page.nextCursor <= cursor) throw Error("Project unavailable");
    cursor = page.nextCursor;
  }
  const baseRef = project.baseRef ?? "HEAD";
  const common = { clientRequestId: task.id, message: task.prompt, outputSchema };
  let launch: unknown;
  if (continuing && binding) {
    // Never target a thread supplied by Discord. Require our own saved run to still be the latest.
    const view = z
      .object({
        thread: z.object({
          threadId: z.literal(binding.threadId),
          projectId: z.literal(projectId),
          latestRunId: z.literal(binding.runId),
          activeRunId: z.null(),
          archived: z.literal(false),
          readOnly: z.literal(false),
          pendingRequestCount: z.literal(0),
        }),
      })
      .parse(await call("t3_thread_read", { threadId: binding.threadId, limit: 1, runLimit: 1 }));
    launch = await call("t3_thread_send", { ...common, threadId: view.thread.threadId, mode: "queue" });
    z.object({ threadId: z.literal(binding.threadId), delivery: z.literal("started") }).parse(launch);
  } else {
    launch = await call("t3_thread_launch", {
      ...common,
      projectId,
      title: "[Sushii] " + task.title,
      workspaceStrategy: project.worktree
        ? { type: "worktree", baseRef, startFromOrigin: baseRef.startsWith("origin/") }
        : { type: "root" },
    });
  }
  const { threadId, runId } = z.object({ threadId: z.string(), runId: z.string() }).parse(launch);
  const result = { type: "finished" as const, id: task.id, threadId };
  const deadline = Date.now() + 45 * 60_000;
  while (Date.now() < deadline) {
    const wait = z
      .object({
        threadId: z.literal(threadId),
        runId: z.literal(runId),
        status: z.string(),
        timedOut: z.boolean(),
        output: z.unknown(),
        resultRun: z.object({ runId: z.literal(runId) }).nullish(),
      })
      .parse(await call("t3_thread_wait", { threadId, runId, timeoutMs: 30000 }));
    if (wait.status === "waiting") return { ...result, status: "needs_input", reply: "Continue in T3 Code." };
    if (wait.status === "completed") {
      const answer = z.object({ summary: z.string().trim().min(1) }).safeParse(wait.output);
      return {
        ...result,
        runId,
        status: "completed",
        reply: answer.success ? answer.data.summary : "Open T3 Code for the result.",
      };
    }
    if (!wait.timedOut) break;
  }
  return { ...result, status: "failed", error: "Could not confirm completion. Check T3 Code before retrying." };
}

export async function runMcpTask(
  task: DispatchedTask,
  project: Project,
  token: string,
  binding?: Binding,
): Promise<Finished & { runId?: string }> {
  const client = new Client({ name: "sushii-owner-dispatch", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1:3773/mcp"), {
        requestInit: { headers: { Authorization: "Bearer " + token }, redirect: "error" },
      }),
    );
    return await launchTask(
      task,
      project,
      async (name, args) => {
        const result = await client.callTool({ name, arguments: args });
        if (result.isError) throw Error("T3 tool failed");
        if (result.structuredContent) return result.structuredContent;
        const first = Array.isArray(result.content) ? result.content[0] : undefined;
        return first?.type === "text" ? JSON.parse(first.text) : undefined;
      },
      binding,
    );
  } finally {
    await client.close().catch(() => {});
  }
}
