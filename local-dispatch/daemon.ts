// Runs on the owner's machine: holds a WebSocket to sushii-agent and starts a T3 Code thread for
// each dispatched task. Usage: node --experimental-transform-types local-dispatch/daemon.ts [config.json]
import WebSocket from "ws";
import { execFile } from "node:child_process";
import { runMcpTask, type Binding } from "./t3Mcp.ts";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { DaemonMessage, DispatchedTask, ServerMessage } from "../src/localDispatch/protocol.ts";

const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

const configSchema = z.object({
  url: z
    .string()
    .url()
    .refine((value) => new URL(value).protocol === "wss:"),
  tailnetIp: z.string().ip({ version: "v4" }).optional(),
  mcpTokenFile: z.string().optional(),
  tokenFile: z.string(),
  t3Bin: z.string().default("t3"),
  stateFile: z.string().default("~/.local/state/sushii-local-dispatch/state.json"),
  projects: z.record(
    z.object({
      path: z.string(),
      baseRef: z.string().optional(),
      about: z.string().optional(),
      /** Off for ops work that should act on the live checkout rather than a throwaway branch. */
      worktree: z.boolean().default(true),
    }),
  ),
});
export type DaemonConfig = z.infer<typeof configSchema>;

export type Finished = Extract<DaemonMessage, { type: "finished" }>;

interface State {
  bindings?: Record<string, Binding>;
  started: Record<string, { title: string; startedAt: number }>;
  /** Results not yet acked by the server; re-sent on every reconnect. */
  finished: Record<string, Finished>;
}

export class StateFile {
  state: State;
  constructor(private readonly path: string) {
    try {
      this.state = JSON.parse(readFileSync(path, "utf8")) as State;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      this.state = { started: {}, finished: {} };
    }
  }
  save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

export type Spawn = (cmd: string[], stdin: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

const cliSpawn: Spawn = ([bin, ...args], stdin) =>
  new Promise((resolve) => {
    const child = execFile(bin, args, { timeout: 45 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ exitCode: err ? Number(err.code) || 1 : 0, stdout, stderr });
    });
    child.stdin?.on("error", () => {}).end(stdin);
  });

/** Runs one task through `t3 thread start --wait --json` and maps its outcome to a `finished` message. */
export async function runTask(
  config: DaemonConfig,
  task: DispatchedTask,
  spawn: Spawn = cliSpawn,
  binding?: Binding,
): Promise<Finished & { runId?: string }> {
  const project = config.projects[task.project];
  if (!Object.hasOwn(config.projects, task.project) || !project)
    return { type: "finished", id: task.id, status: "failed", error: `No local project named "${task.project}".` };

  if (config.mcpTokenFile) {
    let token: string | undefined;
    try {
      token = readFileSync(expandHome(config.mcpTokenFile), "utf8").trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    // Choose once, before launch. Never retry an ambiguous MCP failure via CLI.
    if (token !== undefined) {
      if (!token) throw Error("Empty MCP token");
      return runMcpTask(task, { ...project, path: expandHome(project.path) }, token, binding);
    }
  }
  if (task.continueThread !== undefined) throw Error("Follow-ups require MCP");
  const cmd = [config.t3Bin, "thread", "start", expandHome(project.path), "-", "--title", "[Sushii] " + task.title];
  if (project.worktree) cmd.push("--worktree", project.baseRef ?? "HEAD");
  cmd.push("--wait", "--json");

  const { exitCode, stdout, stderr } = await spawn(cmd, task.prompt);
  let out: { threadId?: string; status?: string; reply?: string | null; error?: string | null } | undefined;
  try {
    out = JSON.parse(stdout);
  } catch {
    out = undefined;
  }
  const status = exitCode === 0 && out?.threadId ? "completed" : exitCode === 2 ? "needs_input" : "failed";
  return {
    type: "finished",
    id: task.id,
    status,
    threadId: out?.threadId,
    reply: status === "completed" ? (out?.reply ?? undefined) : undefined,
    error:
      status !== "failed"
        ? undefined
        : stderr.includes("No T3 Code project matches")
          ? "No T3 Code project matches this project."
          : "Check T3 Code for the run before retrying.",
  };
}

const PING_MS = 30_000;
const DEAD_MS = 75_000;
const MAX_BACKOFF_MS = 60_000;

export class Daemon {
  private ws: WebSocket | undefined;
  private lastHeard = 0;
  private backoff = 1000;

  constructor(
    private readonly config: DaemonConfig,
    private readonly token: string,
    private readonly store: StateFile,
    private readonly spawn: Spawn = cliSpawn,
  ) {
    // A run that was in flight when the daemon last stopped has no result to report.
    for (const [id, s] of Object.entries(store.state.started)) {
      if (store.state.finished[id]) continue;
      store.state.finished[id] = {
        type: "finished",
        id,
        status: "failed",
        error: `The local daemon restarted while this was running. Check T3 Code for the thread titled "${s.title}".`,
      };
    }
    store.save();
  }

  start(): void {
    this.connect();
    setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastHeard > DEAD_MS) {
        console.warn("no traffic from server, reconnecting");
        this.ws.close();
        return;
      }
      this.send({ type: "ping" });
    }, PING_MS);
  }

  private connect(): void {
    const ip = this.config.tailnetIp;
    const ws = new WebSocket(this.config.url, {
      headers: { Authorization: `Bearer ${this.token}` },
      family: 4,
      lookup: ip ? (_host, _options, cb) => cb(null, ip, 4) : undefined,
    });
    this.ws = ws;
    ws.addEventListener("open", () => {
      console.log("connected");
      this.backoff = 1000;
      this.lastHeard = Date.now();
      const projects = Object.entries(this.config.projects).map(([name, p]) => ({ name, about: p.about }));
      this.send({ type: "hello", projects });
      for (const f of Object.values(this.store.state.finished)) this.send(f);
    });
    ws.addEventListener("message", (event) => {
      this.lastHeard = Date.now();
      void this.onMessage(JSON.parse(String(event.data)) as ServerMessage);
    });
    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      console.warn(
        `disconnected (${event.code}${event.reason ? ` ${event.reason}` : ""}); retrying in ${this.backoff / 1000}s`,
      );
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    });
    ws.addEventListener("error", () => {
      // "close" follows and schedules the reconnect.
    });
  }

  private send(msg: DaemonMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  async onMessage(msg: ServerMessage): Promise<void> {
    if (msg.type === "ack") {
      delete this.store.state.finished[msg.id];
      delete this.store.state.started[msg.id];
      this.store.save();
      return;
    }
    if (msg.type !== "task") return;
    const task = msg.task;
    const done = this.store.state.finished[task.id];
    if (done) return this.send(done);
    if (this.store.state.started[task.id]) return this.send({ type: "accepted", id: task.id });

    // Recorded before acking: a replay after a lost ack must not start a second run.
    this.store.state.started[task.id] = { title: task.title, startedAt: Date.now() };
    this.store.save();
    this.send({ type: "accepted", id: task.id });
    console.log(`task ${task.id.slice(0, 8)} → ${task.project}`);

    let result: Finished;
    try {
      const scope = task.scope;
      const bindings = (this.store.state.bindings ??= {});
      const { runId, ...finished } = await runTask(this.config, task, this.spawn, scope ? bindings[scope] : undefined);
      if (scope && runId && finished.threadId && finished.status === "completed") {
        delete bindings[scope];
        bindings[scope] = { project: task.project, threadId: finished.threadId, runId };
        const keys = Object.keys(bindings);
        if (keys.length > 512) delete bindings[keys[0]];
      }
      result = finished;
    } catch {
      result = {
        type: "finished",
        id: task.id,
        status: "failed",
        error: task.continueThread
          ? "Could not verify the original session or follow-up. Check T3 Code before retrying."
          : "Check T3 Code and the local MCP authorization before retrying.",
      };
    }
    console.log(`task ${task.id.slice(0, 8)} ${result.status}`);
    this.store.state.finished[task.id] = result;
    this.store.save();
    this.send(result);
  }
}

export function loadConfig(path: string): DaemonConfig {
  return configSchema.parse(JSON.parse(readFileSync(expandHome(path), "utf8")));
}

if (import.meta.main) {
  const config = loadConfig(process.argv[2] ?? "~/.config/sushii-local-dispatch/config.json");
  const token = readFileSync(expandHome(config.tokenFile), "utf8").trim();
  new Daemon(config, token, new StateFile(expandHome(config.stateFile))).start();
}
