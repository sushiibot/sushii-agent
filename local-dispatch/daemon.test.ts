import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { launchTask } from "./t3Mcp.ts";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, runTask, StateFile, type DaemonConfig, type Spawn } from "./daemon.ts";

const CONFIG: DaemonConfig = {
  url: "ws://localhost:1/local-dispatch",
  tokenFile: "unused",
  t3Bin: "t3",
  stateFile: "unused",
  projects: { "home-lab": { path: "/repos/home-lab", worktree: false }, bot: { path: "/repos/bot", worktree: true } },
};
const TASK = { id: "t1", project: "bot", title: "Fix it", prompt: "do the thing" };

const fakeSpawn = (
  exitCode: number,
  stdout: string,
  stderr = "",
): Spawn & { calls: { cmd: string[]; stdin: string }[] } => {
  const calls: { cmd: string[]; stdin: string }[] = [];
  const fn = (async (cmd: string[], stdin: string) => {
    calls.push({ cmd, stdin });
    return { exitCode, stdout, stderr };
  }) as Spawn & { calls: typeof calls };
  fn.calls = calls;
  return fn;
};

describe("runTask", () => {
  test("starts a worktree thread with the prompt on stdin and maps a completed run", async () => {
    const spawn = fakeSpawn(0, JSON.stringify({ threadId: "mcp:1", status: "completed", reply: "done", error: null }));
    const result = await runTask(CONFIG, TASK, spawn);
    expect(spawn.calls[0]).toEqual({
      cmd: [
        "t3",
        "thread",
        "start",
        "/repos/bot",
        "-",
        "--title",
        "[Sushii] Fix it",
        "--worktree",
        "HEAD",
        "--wait",
        "--json",
      ],
      stdin: "do the thing",
    });
    expect(result).toEqual({
      type: "finished",
      id: "t1",
      status: "completed",
      threadId: "mcp:1",
      reply: "done",
      error: undefined,
    });
  });

  test("skips the worktree when the project opts out, and maps exit 2 to needs_input", async () => {
    const spawn = fakeSpawn(2, JSON.stringify({ threadId: "mcp:2", reply: "which host?" }));
    const result = await runTask(CONFIG, { ...TASK, project: "home-lab" }, spawn);
    expect(spawn.calls[0].cmd).not.toContain("--worktree");
    expect(result.status).toBe("needs_input");
  });

  test("redacts stderr when t3 prints no JSON, and unknown projects without spawning", async () => {
    const spawn = fakeSpawn(1, "", "No T3 Code project matches '/repos/bot'.");
    expect((await runTask(CONFIG, TASK, spawn)).error).toContain("No T3 Code project matches");
    const unused = fakeSpawn(0, "{}");
    expect((await runTask(CONFIG, { ...TASK, project: "nope" }, unused)).status).toBe("failed");
    expect(unused.calls).toHaveLength(0);
  });
});

describe("Daemon task handling", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dispatch-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("a replayed task id never starts a second run", async () => {
    const spawn = fakeSpawn(0, JSON.stringify({ threadId: "mcp:1", reply: "ok" }));
    const daemon = new Daemon(CONFIG, "tok", new StateFile(join(dir, "s.json")), spawn);
    await daemon.onMessage({ type: "task", task: TASK });
    await daemon.onMessage({ type: "task", task: TASK });
    expect(spawn.calls).toHaveLength(1);
  });

  test("an ack clears the task; a run interrupted by a restart is reported as failed", async () => {
    const path = join(dir, "s.json");
    const store = new StateFile(path);
    store.state.started.gone = { title: "Interrupted", startedAt: 1 };
    store.save();

    const reloaded = new StateFile(path);
    new Daemon(CONFIG, "tok", reloaded, fakeSpawn(0, "{}"));
    expect(reloaded.state.finished.gone?.status).toBe("failed");
    expect(reloaded.state.finished.gone?.error).toContain("Interrupted");

    const daemon = new Daemon(CONFIG, "tok", reloaded, fakeSpawn(0, "{}"));
    await daemon.onMessage({ type: "ack", id: "gone" });
    expect(new StateFile(path).state).toEqual({ started: {}, finished: {} });
  });
});

test("MCP binds the configured project, one launch and only the requested run's answer", async () => {
  const calls: string[] = [];
  const result = await launchTask(TASK, { ...CONFIG.projects.bot, baseRef: "origin/main" }, async (name, args) => {
    calls.push(name);
    if (name === "t3_project_list")
      return args.cursor === 0
        ? { projects: [{ id: "old", workspaceRoot: "/repos/bot", archivedAt: "yesterday" }], nextCursor: 1 }
        : { projects: [{ id: "p", workspaceRoot: "/repos/bot" }] };
    if (name === "t3_thread_launch") {
      expect(args).toMatchObject({
        projectId: "p",
        title: "[Sushii] Fix it",
        message: TASK.prompt,
        clientRequestId: TASK.id,
        workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      });
      return { threadId: "t", runId: "r" };
    }
    expect(args).toMatchObject({ threadId: "t" });
    expect(name).toBe("t3_thread_wait");
    return { threadId: "t", runId: "r", status: "completed", timedOut: false, output: { summary: "fixed" } };
  });
  expect(calls).toEqual(["t3_project_list", "t3_project_list", "t3_thread_launch", "t3_thread_wait"]);
  expect(result.reply).toBe("fixed");
});

test("follow-ups require a local binding and unchanged idle project session, only returning its new summary", async () => {
  const task = { ...TASK, continueThread: "t" };
  const binding = { threadId: "t", runId: "old", project: "bot" };
  const thread = {
    threadId: "t",
    projectId: "p",
    activeRunId: null,
    latestRunId: "old",
    readOnly: false,
    archived: false,
    pendingRequestCount: 0,
  };
  let sends = 0;
  let returnedRun = "new";
  const call = async (name: string, args: Record<string, unknown>) => {
    switch (name) {
      case "t3_project_list":
        return { projects: [{ id: "p", workspaceRoot: "/repos/bot" }] };
      case "t3_thread_read":
        return { thread, items: [{ text: "unrelated history" }] };
      case "t3_thread_send":
        expect(args.threadId).toBe("t");
        sends++;
        return { delivery: "started", threadId: "t", runId: "new" };
      case "t3_thread_wait":
        return {
          threadId: "t",
          runId: returnedRun,
          status: "completed",
          timedOut: false,
          output: { summary: "safe", trace: "private" },
        };
      default:
        throw Error("unexpected");
    }
  };
  const run = () => launchTask(task, CONFIG.projects.bot, call, binding);
  await expect(launchTask(task, CONFIG.projects.bot, call)).rejects.toThrow();
  await expect(launchTask({ ...task, continueThread: "other" }, CONFIG.projects.bot, call, binding)).rejects.toThrow();
  thread.latestRunId = "private";
  await expect(run()).rejects.toThrow();
  expect(sends).toBe(0);
  thread.latestRunId = "old";
  expect((await run()).reply).toBe("safe");
  returnedRun = "private";
  await expect(run()).rejects.toThrow();
  await expect(runTask(CONFIG, task, fakeSpawn(0, "{}"))).rejects.toThrow();
});

test("invalid credentials, unknown projects and corrupt replay state fail closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-"));
  try {
    const file = join(dir, "bad");
    writeFileSync(file, "");
    expect(() => new StateFile(file)).toThrow();
    const spawn = fakeSpawn(1, "", "secret");
    await expect(runTask({ ...CONFIG, mcpTokenFile: file }, TASK, spawn)).rejects.toThrow();
    await runTask(CONFIG, { ...TASK, project: "constructor" }, spawn);
    expect(spawn.calls).toHaveLength(0);
    expect((await runTask(CONFIG, TASK, spawn)).error).not.toContain("secret");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
