import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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

const fakeSpawn = (exitCode: number, stdout: string, stderr = ""): Spawn & { calls: { cmd: string[]; stdin: string }[] } => {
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
      cmd: ["t3", "thread", "start", "/repos/bot", "-", "--title", "Fix it", "--worktree", "HEAD", "--wait", "--json"],
      stdin: "do the thing",
    });
    expect(result).toEqual({ type: "finished", id: "t1", status: "completed", threadId: "mcp:1", reply: "done", error: undefined });
  });

  test("skips the worktree when the project opts out, and maps exit 2 to needs_input", async () => {
    const spawn = fakeSpawn(2, JSON.stringify({ threadId: "mcp:2", reply: "which host?" }));
    const result = await runTask(CONFIG, { ...TASK, project: "home-lab" }, spawn);
    expect(spawn.calls[0].cmd).not.toContain("--worktree");
    expect(result.status).toBe("needs_input");
  });

  test("reports stderr when t3 prints no JSON, and unknown projects without spawning", async () => {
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
