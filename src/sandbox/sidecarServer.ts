// Runs in the sandbox container. Keep imports to Node, Bun and sibling files so the image needs no bot code.
import { dlopen, ptr } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fchownSync } from "node:fs";
import { chmod, chown, type FileHandle, mkdir, open, readdir, readFile, readlink, realpath, rm, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { OutputCapture } from "./output.ts";
import { SandboxError, type SandboxExecResult, WORK_DIR } from "./types.ts";
import { workRelative } from "./workPath.ts";

// Linux only. Bun's "pipe" uses socketpairs, which cannot be reopened through /dev/std{out,err}.
// PID 1 must also reap adopted children that Bun did not spawn.
const { symbols: libc } = dlopen("libc.so.6", {
  pipe2: { args: ["ptr", "int"], returns: "int" },
  waitpid: { args: ["int", "ptr", "int"], returns: "int" },
});
const O_CLOEXEC = 0o2000000;
const WNOHANG = 1;

const JOB_ENV = "SANDBOX_JOB";
const SANDBOX_PATH = "/usr/local/bin:/usr/bin:/bin";
/** How long to wait for output held open by a process that left the command's process group. */
const DRAIN_MS = 1_000;

export interface SidecarOptions {
  socketPath: string;
  workRoot: string;
  socketMode?: number;
  /** Both omitted only for local, unprivileged tests with trusted commands. */
  jobUid?: number;
  jobGid?: number;
  maxFileBytes?: number;
  maxWorkspaceUploadBytes?: number;
  maxOutputFileBytes?: number;
  maxCommandTimeoutMs?: number;
  /** Frees a job whose bot died before disposing it. */
  workspaceIdleMs?: number;
  workspaceTtlMs?: number;
}

interface Workspace {
  id: string;
  dir: string;
  inputDir: FileHandle;
  outputDir: FileHandle;
  uploadedBytes: number;
  stagingComplete?: Promise<PromiseSettledResult<unknown>[]>;
  uploads: Set<Promise<unknown>>;
  pending: Set<Promise<unknown>>;
  commands: Set<() => void>;
  lastActivityAt: number;
  idle?: ReturnType<typeof setTimeout>;
  ttl: ReturnType<typeof setTimeout>;
}

export interface Sidecar {
  stop(): Promise<void>;
}

const errorCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group has already exited.
  }
}

/** The production uid is exclusive to this sidecar. A process can erase its environment or
 * leave a process group, but it cannot change uid. The marker is only for same-uid unit tests. */
async function killWorkers(uid: number | undefined, id?: string): Promise<void> {
  if (uid === undefined && !id) return;
  let empty = false;
  for (let pass = 0; pass < 50; pass++) {
    // Only the dedicated PID namespace's init may broadcast. Between jobs all Bun-managed
    // children have exited, so waitpid cannot steal a live command's exit status.
    if (uid !== undefined && process.pid === 1) {
      try {
        process.kill(-1, "SIGKILL");
      } catch (err) {
        if (errorCode(err) !== "ESRCH") throw err;
      }
      while (libc.waitpid(-1, null, WNOHANG) > 0) { /* reap orphans */ }
    }
    let found = false;
    for (const name of await readdir("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        if (uid !== undefined) {
          const status = await readFile(`/proc/${name}/status`, "utf8");
          if (Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== uid) continue;
        } else {
          const env = await readFile(`/proc/${name}/environ`, "latin1").catch(() => "");
          if (!env.split("\0").includes(`${JOB_ENV}=${id}`)) continue;
        }
        process.kill(Number(name), "SIGKILL");
        found = true;
      } catch (err) {
        if (errorCode(err) !== "ENOENT" && errorCode(err) !== "ESRCH") throw err;
        if (uid !== undefined) found = true;
      }
    }
    // Scan again after the last kill to catch a child forked during enumeration.
    if (!found && (empty || uid === undefined)) return;
    empty = !found;
    await Bun.sleep(10);
  }
  throw new Error("Sandbox worker cleanup did not finish.");
}

export async function startSidecar(options: SidecarOptions): Promise<Sidecar> {
  const {
    socketPath, socketMode = 0o660, jobUid, jobGid,
    maxFileBytes = 25 * 1024 * 1024,
    maxWorkspaceUploadBytes = 100 * 1024 * 1024,
    maxOutputFileBytes = 16 * 1024 * 1024,
    maxCommandTimeoutMs = 120_000,
    workspaceIdleMs = 5 * 60_000,
    workspaceTtlMs = 6 * 60_000,
  } = options;
  await mkdir(options.workRoot, { recursive: true });
  const workRoot = await realpath(options.workRoot);
  const dir = join(workRoot, "current");
  const validId = (id: number | undefined) => id !== undefined && Number.isSafeInteger(id) && id > 0 && id < 0xffffffff;
  const workerPrefix: string[] = [];
  if (jobUid !== undefined || jobGid !== undefined) {
    if (!validId(jobUid) || !validId(jobGid) || jobUid === process.getuid!() || jobGid === process.getgid!() || (socketMode & 0o002)) {
      throw new Error("Unsafe sandbox worker identity or socket permissions.");
    }
    workerPrefix.push("choom", "-n", "1000", "--", "setpriv", `--reuid=${jobUid}`, `--regid=${jobGid}`, "--clear-groups", "--no-new-privs", "--");
  }
  let active: Workspace | undefined;
  let busy = false;

  function find(id: string): Workspace {
    if (!active || active.id !== id) throw new SandboxError("Unknown workspace.", 404);
    return active;
  }

  function checkIdle(workspace: Workspace): void {
    if (active !== workspace) return;
    const remaining = workspaceIdleMs - (Date.now() - workspace.lastActivityAt);
    if (remaining <= 0 && !workspace.commands.size) {
      void dispose(workspace.id).catch(() => console.error("workspace expiry failed"));
      return;
    }
    workspace.idle = setTimeout(() => checkIdle(workspace), remaining > 0 ? remaining : workspaceIdleMs);
  }

  // Do not recycle /work until uploads, reads and command output pumps have all stopped.
  async function during(id: string, run: (workspace: Workspace) => Promise<Response>, isUpload = false): Promise<Response> {
    const workspace = find(id);
    workspace.lastActivityAt = Date.now();
    const pending = run(workspace);
    workspace.pending.add(pending);
    if (isUpload) workspace.uploads.add(pending);
    try {
      return await pending;
    } finally {
      workspace.lastActivityAt = Date.now();
      workspace.pending.delete(pending);
      if (isUpload) workspace.uploads.delete(pending);
    }
  }

  async function sweep(cmd: string[]): Promise<void> {
    const proc = Bun.spawn({ cmd, stdout: "ignore", stderr: "ignore", env: { PATH: SANDBOX_PATH } });
    if (await proc.exited !== 0) throw new SandboxError("Sandbox cleanup failed.", 500);
  }

  // The parent is supervisor-owned. Use native traversal for arbitrarily deep trees and
  // delete symlinks themselves, never their targets.
  async function removeTree(): Promise<void> {
    if (workRoot === sep || relative(workRoot, dir) !== "current") throw new Error("Unsafe workspace path.");
    const remove = ["rm", "-rf", "--", dir];
    try {
      await sweep(remove);
    } catch (err) {
      if (jobUid !== undefined) throw err;
      // Same-uid tests lack DAC_OVERRIDE for directories left with mode 000.
      await sweep(["chmod", "-R", "u+rwX", "--", dir]);
      await sweep(remove);
    }
  }

  async function clean(id?: string): Promise<void> {
    await killWorkers(jobUid, id);
    if (jobUid !== undefined) {
      // find handles arbitrary byte filenames and does not follow symlinks. No worker remains to race it.
      await sweep(["find", "/tmp", "/dev/shm", "/dev/mqueue", "-mindepth", "1", "-uid", String(jobUid), "-delete"]);
      // System V objects outlive their creator and have no filesystem entry. The container has a
      // private IPC namespace. Drop privileges here too, so only worker objects can be removed.
      for (const kind of ["shm", "msg", "sem"]) await sweep([...workerPrefix, "ipcrm", `--all=${kind}`]);
    }
    await removeTree();
  }

  const inside = (workspace: Workspace, path: string) => path === workspace.dir || path.startsWith(workspace.dir + sep);

  async function resolveExisting(workspace: Workspace, path: string): Promise<string> {
    const target = await realpath(join(workspace.dir, workRelative(path))).catch((err: unknown) => {
      throw errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR"
        ? new SandboxError("No such file or directory.", 404)
        : new SandboxError("Path could not be resolved.", 403);
    });
    if (!inside(workspace, target)) throw new SandboxError("Path is outside /work.", 403);
    return target;
  }

  async function createWorkspace(signal: AbortSignal): Promise<Response> {
    if (busy) throw new SandboxError("Sandbox is busy.", 503);
    busy = true;
    try {
      await clean();
      if (signal.aborted) throw new SandboxError("Cancelled.", 409);
      const id = randomUUID();
      await mkdir(dir, { mode: 0o700 });
      for (const name of ["in", ".output"]) await mkdir(join(dir, name), { mode: 0o755 });
      for (const path of [join(dir, "out"), join(dir, ".tmp"), dir]) {
        if (path !== dir) await mkdir(path, { mode: 0o700 });
        if (jobUid !== undefined) await chown(path, jobUid, jobGid!);
      }
      // The worker owns /work and can rename either directory or substitute a symlink.
      const outputDir = await open(join(dir, ".output"), constants.O_DIRECTORY | constants.O_RDONLY);
      const inputDir = await open(join(dir, "in"), constants.O_DIRECTORY | constants.O_RDONLY).catch(async (err) => {
        await outputDir.close();
        throw err;
      });
      if (signal.aborted) {
        await Promise.all([outputDir.close(), inputDir.close()]);
        await removeTree();
        throw new SandboxError("Cancelled.", 409);
      }
      const ttl = setTimeout(() => void dispose(id).catch(() => console.error("workspace expiry failed")), workspaceTtlMs);
      active = { id, dir, inputDir, outputDir, uploadedBytes: 0, uploads: new Set(), pending: new Set(), commands: new Set(), lastActivityAt: Date.now(), ttl };
      checkIdle(active);
      return Response.json({ id }, { status: 201 });
    } catch (err) {
      busy = false;
      throw err;
    }
  }

  async function putFile(workspace: Workspace, path: string | null, body: Uint8Array): Promise<Response> {
    const relative = workRelative(path ?? "");
    if (!relative.startsWith("in/")) throw new SandboxError("Uploads must be under /work/in.", 403);
    const name = relative.slice("in/".length);
    const input = `/proc/self/fd/${workspace.inputDir.fd}`;
    // Late uploads may race detached workers. Only ever create a single new leaf
    // relative to the pinned directory. Never walk or create a worker-controlled parent.
    if (workspace.stagingComplete && (workspace.commands.size || name.includes("/") || await readlink(input) !== join(dir, "in"))) {
      throw new SandboxError("Input directory unavailable for staging.", 409);
    }
    if (body.length > maxFileBytes || workspace.uploadedBytes + body.length > maxWorkspaceUploadBytes) {
      throw new SandboxError("Upload exceeds the workspace limit.", 413);
    }
    workspace.uploadedBytes += body.length;
    const target = join(input, name);
    let created = false;
    try {
      if (name.includes("/")) await mkdir(dirname(target), { recursive: true, mode: 0o755 });
      const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o444);
      created = true;
      try {
        await file.writeFile(body);
      } finally {
        await file.close();
      }
    } catch (err) {
      workspace.uploadedBytes -= body.length;
      if (created) await unlink(target).catch(() => {});
      const code = errorCode(err);
      if (code === "EEXIST") throw new SandboxError("Staged input file already exists.", 409);
      if (code === "ENOSPC") throw new SandboxError("Sandbox storage full while staging file.", 507);
      throw err;
    }
    return new Response(null, { status: 204 });
  }

  async function read(workspace: Workspace, input: { path: string; maxBytes: number; truncate?: boolean }): Promise<Response> {
    if (typeof input.path !== "string" || !Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1) throw new SandboxError("Invalid read request.");
    const target = await resolveExisting(workspace, input.path);
    // O_NONBLOCK keeps a FIFO from blocking the open.
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err: unknown) => {
      throw new SandboxError(`Cannot open file (${errorCode(err) ?? "unknown"}).`, 403);
    });
    try {
      // A command can swap a parent directory for a symlink after realpath, so check what was opened.
      if (!inside(workspace, await readlink(`/proc/self/fd/${file.fd}`))) throw new SandboxError("Path is outside /work.", 403);
      const stat = await file.stat();
      if (!stat.isFile()) throw new SandboxError("Not a regular file.");
      const limit = Math.min(input.maxBytes, maxFileBytes);
      if (stat.size > limit && !input.truncate) throw new SandboxError(`File is ${stat.size} bytes, over the ${limit} byte read limit.`, 413);
      const bytes = Buffer.alloc(Math.min(stat.size, limit));
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      return new Response(bytes.subarray(0, length));
    } finally {
      await file.close();
    }
  }

  async function exec(workspace: Workspace, input: { command: string; cwd?: string; timeoutMs: number }, signal: AbortSignal): Promise<SandboxExecResult> {
    if (typeof input.command !== "string" || !(input.timeoutMs > 0)) throw new SandboxError("Invalid exec request.");
    // Finish all initial (potentially nested) uploads before any worker can run.
    workspace.stagingComplete ??= Promise.allSettled(workspace.uploads);
    await workspace.stagingComplete;
    const cwd = await resolveExisting(workspace, input.cwd ?? WORK_DIR);
    if (signal.aborted || active !== workspace) throw new SandboxError("Cancelled.", 409);
    const root = jobUid !== undefined ? WORK_DIR : workspace.dir;
    const filename = `${randomUUID()}.log`;
    const capture = new OutputCapture(`/proc/self/fd/${workspace.outputDir.fd}/${filename}`, maxOutputFileBytes);
    const pipe = new Int32Array(2);
    if (libc.pipe2(ptr(pipe), O_CLOEXEC) !== 0) throw new SandboxError("Cannot create output pipe.", 500);
    const [readFd, writeFd] = pipe;
    const spawn = () => Bun.spawn({
      cmd: [...workerPrefix, "bash", "-c", input.command],
      cwd,
      // Built from scratch: nothing from the server's environment may reach a command.
      env: {
        PATH: SANDBOX_PATH, LANG: "C.UTF-8", HOME: root, TMPDIR: join(root, ".tmp"),
        PWD: root + cwd.slice(workspace.dir.length), [JOB_ENV]: workspace.id,
      },
      stdin: "ignore", stdout: writeFd, stderr: writeFd,
      detached: true,
    });
    let proc: ReturnType<typeof spawn>;
    try {
      if (jobUid !== undefined) fchownSync(writeFd, jobUid, jobGid!);
      proc = spawn();
    } catch (err) {
      closeSync(readFd);
      if (errorCode(err) === "E2BIG") throw new SandboxError("Sandbox command too large.", 400);
      throw err;
    } finally {
      closeSync(writeFd);
    }
    let timedOut = false;
    const kill = () => killGroup(proc.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, Math.min(input.timeoutMs, maxCommandTimeoutMs));
    signal.addEventListener("abort", kill, { once: true });
    workspace.commands.add(kill);

    const reader = Bun.file(readFd).stream().getReader();
    const pump = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        workspace.lastActivityAt = Date.now();
        capture.push(value);
      }
    })().catch(() => {});
    try {
      await proc.exited;
      // Background children would otherwise hold the output pipes open and outlive the command.
      kill();
      await Promise.race([pump, Bun.sleep(DRAIN_MS)]);
    } finally {
      await reader.cancel().catch(() => {});
      closeSync(readFd);
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
      workspace.commands.delete(kill);
    }
    const { output, truncated, saved, savedBytes } = capture.finish();
    return {
      exitCode: proc.exitCode, timedOut, output, truncated, totalBytes: capture.totalBytes,
      ...(saved ? { outputPath: `${WORK_DIR}/.output/${filename}`, savedBytes } : {}),
    };
  }

  async function dispose(id: string): Promise<void> {
    if (active?.id !== id) return;
    const workspace = active;
    active = undefined;
    clearTimeout(workspace.ttl);
    clearTimeout(workspace.idle);
    try {
      for (const kill of workspace.commands) kill();
      await Promise.allSettled(workspace.pending);
      await Promise.all([workspace.outputDir.close(), workspace.inputDir.close()]);
      await clean(id);
    } finally {
      // Even on failure, the next create must pass clean() before it may serve a job.
      busy = false;
    }
  }

  const handle = async (run: () => Promise<Response>): Promise<Response> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof SandboxError) return Response.json({ error: err.message }, { status: err.status });
      console.error("sidecar request failed", errorCode(err));
      return Response.json({ error: "Sandbox request failed." }, { status: 500 });
    }
  };

  await rm(socketPath, { force: true });
  const server = Bun.serve({
    unix: socketPath,
    maxRequestBodySize: maxFileBytes,
    routes: {
      "/workspaces": { POST: (req) => handle(() => createWorkspace(req.signal)) },
      "/workspaces/:id": {
        DELETE: (req) => handle(async () => {
          await dispose(req.params.id);
          return new Response(null, { status: 204 });
        }),
      },
      "/workspaces/:id/files": {
        PUT: (req) => handle(async () => {
          const bytes = new Uint8Array(await req.arrayBuffer());
          return during(req.params.id, (workspace) => putFile(workspace, new URL(req.url).searchParams.get("path"), bytes), true);
        }),
      },
      "/workspaces/:id/read": {
        POST: (req) => handle(async () => {
          const input = await req.json() as Parameters<typeof read>[1];
          return during(req.params.id, (workspace) => read(workspace, input));
        }),
      },
      "/workspaces/:id/exec": {
        POST: (req, server) => handle(async () => {
          const input = await req.json() as Parameters<typeof exec>[1];
          // Quiet commands have their own deadline and may outlast the HTTP idle timeout.
          server.timeout(req, 0);
          return during(req.params.id, async (workspace) => Response.json(await exec(workspace, input, req.signal)));
        }),
      },
    },
    fetch: () => Response.json({ error: "Not found." }, { status: 404 }),
  });
  await chmod(socketPath, socketMode);

  return {
    async stop() {
      if (active) await dispose(active.id);
      await server.stop(true);
      await rm(socketPath, { force: true });
    },
  };
}
