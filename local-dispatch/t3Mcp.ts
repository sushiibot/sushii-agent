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
const messages = z.object({
  recentRuns: z.array(z.object({ runId: z.string(), status: z.string() })),
  items: z.array(
    z.object({
      runId: z.string().nullable(),
      createdBy: z.string().nullable(),
      visibility: z.string(),
      status: z.string(),
      text: z.string().nullable(),
      subagentId: z.string().nullish(),
    }),
  ),
});

export async function launchTask(task: DispatchedTask, project: Project, call: Call): Promise<Finished> {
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
  const { threadId, runId } = z.object({ threadId: z.string(), runId: z.string() }).parse(
    await call("t3_thread_launch", {
      projectId,
      clientRequestId: task.id,
      title: task.title,
      message: task.prompt,
      workspaceStrategy: project.worktree
        ? { type: "worktree", baseRef, startFromOrigin: baseRef.startsWith("origin/") }
        : { type: "root" },
    }),
  );
  const result = { type: "finished" as const, id: task.id, threadId };
  // Only read messages from this run. A later human follow-up must never leak into Discord.
  const deadline = Date.now() + 45 * 60_000;
  while (Date.now() < deadline) {
    await call("t3_thread_wait", { threadId, runId, timeoutMs: 30000 });
    const view = messages.parse(await call("t3_thread_read", { threadId, view: "messages", limit: 10, runLimit: 10 }));
    const status = view.recentRuns.find((r) => r.runId === runId)?.status;
    if (status === "waiting") return { ...result, status: "needs_input", reply: "Continue in T3 Code." };
    if (status === "completed") {
      const answer = view.items.find(
        (m) =>
          m.createdBy === "agent" &&
          m.runId === runId &&
          !m.subagentId &&
          m.visibility === "local" &&
          m.status === "completed",
      );
      return { ...result, status, reply: answer?.text || "Open T3 Code for the result." };
    }
    if (!status || !["preparing", "queued", "starting", "running"].includes(status)) break;
  }
  return { ...result, status: "failed", error: "Could not confirm completion. Check T3 Code before retrying." };
}

export async function runMcpTask(task: DispatchedTask, project: Project, token: string): Promise<Finished> {
  const client = new Client({ name: "sushii-owner-dispatch", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1:3773/mcp"), {
        requestInit: { headers: { Authorization: "Bearer " + token }, redirect: "error" },
      }),
    );
    return await launchTask(task, project, async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw Error("T3 tool failed");
      if (name === "t3_thread_wait") return;
      if (result.structuredContent) return result.structuredContent;
      const first = Array.isArray(result.content) ? result.content[0] : undefined;
      return first?.type === "text" ? JSON.parse(first.text) : undefined;
    });
  } finally {
    await client.close().catch(() => {});
  }
}
