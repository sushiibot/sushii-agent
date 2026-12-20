import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBashToolDefinition, createReadToolDefinition, SettingsManager } from "@earendil-works/pi-coding-agent";
import { hasPoppler, syntheticPdf } from "../utils/__fixtures__/pdf.ts";
import { type FakeToolCall, startFakeModel } from "./__fixtures__/fakeModel.ts";
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES, tailText } from "./output.ts";
import { createSandboxOperations, DEFAULT_SANDBOX_LIMITS, runSandboxedPiSubagent, startSandboxedPiSession } from "./piRunner.ts";
import { createSidecarBackend } from "./sidecarClient.ts";
import { type Sidecar, startSidecar } from "./sidecarServer.ts";
import { type SandboxBackend, SandboxError, sandboxErrorFields, type SandboxWorkspace } from "./types.ts";

const LONG = 20_000;
const poppler = test.skipIf(!hasPoppler);
let root: string;
let workRoot: string;
let socketPath: string;
let sidecar: Sidecar;
let backend: SandboxBackend;
const open: SandboxWorkspace[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sandbox-test-"));
  workRoot = join(root, "jobs");
  socketPath = join(root, "sandbox.sock");
  // A crashed sidecar leaves its socket path behind.
  await Bun.write(socketPath, "stale");
  sidecar = await startSidecar({ socketPath, workRoot });
  backend = createSidecarBackend(socketPath);
});
afterAll(async () => {
  await sidecar.stop();
  await rm(root, { recursive: true, force: true });
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((workspace) => workspace.dispose()));
});

async function workspace(): Promise<SandboxWorkspace> {
  const created = await backend.createWorkspace();
  open.push(created);
  return created;
}
const exec = (target: SandboxWorkspace, command: string, timeoutMs = 10_000) => target.exec(command, { timeoutMs });

async function expectDead(pid: number): Promise<void> {
  expect(pid).toBeGreaterThan(1);
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => null);
    if (status === null || /^State:\s+Z\b/m.test(status)) return;
    await Bun.sleep(20);
  }
  throw new Error(`process ${pid} is still running`);
}
async function pidFrom(target: SandboxWorkspace, path: string): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const text = await target.readFile(path, { maxBytes: 20 }).then(String, () => "");
    if (text.trim()) return Number(text);
    await Bun.sleep(20);
  }
  throw new Error(`${path} was never written`);
}
const piTempFiles = async () => (await readdir(tmpdir())).filter((name) => name.startsWith("pi-bash-")).sort();

function piTools(target: SandboxWorkspace, limits = {}) {
  const operations = createSandboxOperations(target, { ...DEFAULT_SANDBOX_LIMITS, ...limits }, new AbortController().signal);
  const bash = createBashToolDefinition("/work", { operations: operations.bash, exposeSessionEnvironment: false });
  const read = createReadToolDefinition("/work", { operations: operations.read, autoResizeImages: false });
  const ctx = { cwd: "/work" } as never;
  return {
    bash: (command: string, timeout?: number, signal?: AbortSignal) => bash.execute("id", { command, timeout }, signal, undefined, ctx),
    read: (path: string) => read.execute("id", { path }, undefined, undefined, ctx),
  };
}
const textOf = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text;

async function expectShell(job: SandboxWorkspace) {
  const result = await exec(job, "[[ $(cat <(echo hi)) == hi ]] && echo hi | tee /dev/stderr && echo ok > /dev/stdout");
  expect(result).toMatchObject({ exitCode: 0, output: "hi\nhi\nok\n" });
}

describe("sidecar", () => {
  test("log fields contain only fixed categories and status codes", () => {
    const privateData = "file.txt: command, stdout, stderr and prompt";
    for (const [status, category] of [[502, "socket_unavailable"], [503, "sandbox_busy"], [400, "sandbox_error"]] as const) {
      expect(sandboxErrorFields(new SandboxError(privateData, status))).toEqual({ category, status });
    }
    expect(sandboxErrorFields(new Error(privateData))).toEqual({ category: "model_error" });
    expect(sandboxErrorFields(privateData, AbortSignal.abort(privateData))).toEqual({ category: "aborted" });
  });

  test("aborting while waiting for a busy sidecar preserves the caller's reason", async () => {
    await workspace();
    const controller = new AbortController();
    const queued = backend.createWorkspace({ signal: controller.signal });
    await Bun.sleep(40);
    controller.abort(new Error("cancelled in queue"));
    await expect(queued).rejects.toThrow("cancelled in queue");
  });

  test("Bash syntax and both /dev output descriptors work", async () => {
    await expectShell(await workspace());
  });

  test("an oversized command returns a client error and leaves the workspace usable", async () => {
    const job = await workspace();
    await expect(exec(job, "a".repeat(256 * 1024))).rejects.toMatchObject({ status: 400, message: "Sandbox command too large." });
    expect((await exec(job, "true")).exitCode).toBe(0);
  });

  test("idle expiry follows activity and never interrupts a live command", async () => {
    const path = join(root, "idle.sock");
    const server = await startSidecar({ socketPath: path, workRoot: join(root, "idle"), workspaceIdleMs: 300 });
    try {
      const client = createSidecarBackend(path, { acquireTimeoutMs: 0 });
      const job = await client.createWorkspace();
      await Bun.sleep(175);
      await job.writeFile("in/file", Buffer.from("data"));
      await Bun.sleep(175);
      expect(String(await job.readFile("in/file", { maxBytes: 4 }))).toBe("data");
      await Bun.sleep(175);
      expect((await exec(job, "sleep 0.5; echo done")).output).toBe("done\n");
      await expect(client.createWorkspace()).rejects.toThrow("busy");
      await Bun.sleep(500);
      await expect(exec(job, "true")).rejects.toThrow("Unknown workspace");
      await (await client.createWorkspace()).dispose();
    } finally {
      await server.stop();
    }
  });

  test("commands get a fixed environment and no bot variables", async () => {
    expect(process.env["OPENAI_API_KEY"]).toBeTruthy();
    const { output, exitCode } = await exec(await workspace(), "env");
    expect(exitCode).toBe(0);
    const names = output.trim().split("\n").map((line) => line.split("=")[0]!).filter((name) => !["_", "SHLVL", "OLDPWD"].includes(name));
    expect(names.sort()).toEqual(["HOME", "LANG", "PATH", "PWD", "SANDBOX_JOB", "TMPDIR"]);
  });

  test("the container entrypoint refuses to start with a secret in its environment", async () => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "sidecarMain.ts")], {
      env: { PATH: process.env["PATH"], DISCORD_TOKEN: "canary-value" },
      stdout: "pipe", stderr: "pipe",
    });
    expect(await proc.exited).toBe(1);
    const stderr = await new Response(proc.stderr).text();
    expect(stderr).toContain("DISCORD_TOKEN");
    expect(stderr).not.toContain("canary-value");
  });

  test("the production entrypoint refuses to supervise workers outside PID 1", async () => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "sidecarMain.ts")], {
      env: { PATH: process.env["PATH"] }, stdout: "ignore", stderr: "pipe",
    });
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stderr).text()).toContain("Run the sandbox as PID 1");
  });

  test("rejects partial, shared, or root worker identities and worker-writable sockets", async () => {
    for (const unsafe of [
      { jobUid: 10002 }, { jobGid: 10002 }, { jobUid: 0, jobGid: 10002 },
      { jobUid: process.getuid!(), jobGid: 10002 }, { jobUid: 10002, jobGid: process.getgid!() },
      { jobUid: 10002, jobGid: 10002, socketMode: 0o666 },
    ]) {
      await expect(startSidecar({ workRoot, socketPath: join(root, "unsafe.sock"), ...unsafe })).rejects.toThrow("Unsafe");
    }
  });

  test("files round-trip and each job sees only its own directory listing", async () => {
    const a = await workspace();
    await a.writeFile("/work/in/deep/01.txt", Buffer.from("from a"));
    expect((await a.readFile("/work/in/deep/01.txt", { maxBytes: 100 })).toString()).toBe("from a");
    expect((await exec(a, "cat in/deep/01.txt")).output).toBe("from a");
    expect((await a.exec("pwd; cat 01.txt", { cwd: "/work/in/deep", timeoutMs: 5_000 })).output).toContain("from a");
    await a.dispose();
    const b = await workspace();
    await expect(b.readFile("/work/in/deep/01.txt", { maxBytes: 100 })).rejects.toThrow("No such file");
  });

  test("traversal and symlink escapes are blocked by the client and again by the server", async () => {
    const target = await workspace();
    await target.writeFile("/work/in/01.txt", Buffer.from("inside"));
    await exec(target, "ln -s /etc/hostname escape; ln -s /etc etc; ln -s loop loop; mkfifo pipe; ln -s in/01.txt ok");
    const read = (path: string) => target.readFile(path, { maxBytes: 1_000 });
    expect((await read("/work/ok")).toString()).toBe("inside");
    for (const path of ["../../etc/passwd", "/work/../etc/passwd", "/etc/passwd", "/work/escape", "/work/etc/passwd", "/workother/x"]) {
      await expect(read(path)).rejects.toThrow("outside /work");
    }
    await expect(read("/work/loop")).rejects.toBeInstanceOf(SandboxError);
    await expect(read("/work/pipe")).rejects.toThrow("Not a regular file");
    await expect(read("/work/in")).rejects.toThrow("Not a regular file");
    await expect(target.writeFile("/work/etc/new/x", Buffer.from("x"))).rejects.toThrow("under /work/in");
    await expect(target.writeFile("/work/escape", Buffer.from("x"))).rejects.toThrow("under /work/in");
    await expect(target.writeFile("in/sub/x", Buffer.from("x"))).rejects.toThrow("unavailable for staging");
    await target.writeFile("in/new", Buffer.from("new"));
    expect((await exec(target, "cat in/new; mv in old; ln -s out in")).output).toBe("new");
    await expect(target.writeFile("in/x", Buffer.from("x"))).rejects.toThrow("unavailable for staging");
    expect((await exec(target, "ls -A out")).output).toBe("");
    await expect(target.exec("pwd", { cwd: "/work/etc", timeoutMs: 1_000 })).rejects.toThrow("outside /work");

    // The client rejects these too, so call the server without it.
    for (const path of ["../../etc/passwd", "/etc/passwd"]) {
      const response = await fetch(`http://sandbox/workspaces/${target.id}/read`, {
        unix: socketPath, method: "POST", body: JSON.stringify({ path, maxBytes: 100 }),
      });
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("root:");
    }
  });

  test("reads are size-capped", async () => {
    const target = await workspace();
    await exec(target, "head -c 5000 /dev/zero > big");
    await expect(target.readFile("/work/big", { maxBytes: 100 })).rejects.toThrow("5000 bytes");
    expect((await target.readFile("/work/big", { maxBytes: 100, truncate: true })).length).toBe(100);
  });

  test("large output keeps its tail and is saved inside the sandbox", async () => {
    const target = await workspace();
    const result = await exec(target, "seq 1 20000");
    expect(result.totalBytes).toBeGreaterThan(50 * 1024);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
    expect(result.output.split("\n").length).toBeLessThanOrEqual(MAX_OUTPUT_LINES);
    expect(result.output.trimEnd()).toEndWith("20000");
    expect(result.outputPath).toStartWith("/work/.output/");
    expect((await target.readFile(result.outputPath!, { maxBytes: 1_000_000 })).length).toBe(result.totalBytes);
    expect((await exec(target, "echo small; ls .output")).output).not.toContain("small.log");
    expect((await exec(target, "echo small")).outputPath).toBeUndefined();
  });

  test("a worker cannot redirect the saved output file by replacing .output", async () => {
    const target = await workspace();
    await exec(target, "mv .output original; ln -s out .output");
    const result = await exec(target, "seq 1 20000");
    expect(result.truncated).toBe(true);
    expect((await exec(target, "ls -A out")).output).toBe("");
    expect((await exec(target, "ls -A original")).output).toContain(".log");
  });

  test("a timeout kills the command and its children", async () => {
    const target = await workspace();
    const started = Date.now();
    const result = await exec(target, "echo early; trap '' TERM; sleep 300 & echo $! > child; wait", 400);
    expect(result).toMatchObject({ timedOut: true, exitCode: null, output: "early\n" });
    expect(Date.now() - started).toBeLessThan(3_000);
    await expectDead(await pidFrom(target, "/work/child"));
  });

  test("a background child neither hangs the command nor outlives it", async () => {
    const target = await workspace();
    const started = Date.now();
    const result = await exec(target, "sleep 300 & echo $! > child; echo done");
    expect(result).toMatchObject({ timedOut: false, exitCode: 0, output: "done\n" });
    expect(Date.now() - started).toBeLessThan(2_000);
    await expectDead(await pidFrom(target, "/work/child"));
  });

  test("a detached writer cannot hold the output pipe open indefinitely", async () => {
    const target = await workspace();
    const started = Date.now();
    const result = await exec(target, "setsid sh -c 'echo $$ > writer; exec sleep 30' & while [[ ! -s writer ]]; do sleep 0.01; done; echo done");
    expect(result).toMatchObject({ exitCode: 0, output: "done\n" });
    expect(Date.now() - started).toBeLessThan(2_500);
    const pid = await pidFrom(target, "writer");
    await target.dispose();
    await expectDead(pid);
  });

  test("aborting the client kills the running command", async () => {
    const target = await workspace();
    const controller = new AbortController();
    const running = target.exec("echo $$ > pid; sleep 300", { timeoutMs: 60_000, signal: controller.signal });
    running.catch(() => {});
    const pid = await pidFrom(target, "/work/pid");
    controller.abort(new Error("turn cancelled"));
    await expect(running).rejects.toThrow("turn cancelled");
    await expectDead(pid);
  });

  test("dispose kills detached processes, removes unreadable files, and is idempotent", async () => {
    const target = await workspace();
    await exec(target, "setsid sh -c 'echo $$ > pid; exec sleep 300' >/dev/null 2>&1 & while [ ! -s pid ]; do sleep 0.05; done; mkdir -p locked/inner; touch locked/inner/f; chmod 000 locked");
    const pid = await pidFrom(target, "/work/pid");
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(existsSync(join(workRoot, "current"))).toBe(true);
    await target.dispose();
    await expectDead(pid);
    expect(existsSync(join(workRoot, "current"))).toBe(false);
    await target.dispose();
    expect((await fetch(`http://sandbox/workspaces/${target.id}`, { unix: socketPath, method: "DELETE" })).status).toBe(204);
    await expect(exec(target, "true")).rejects.toThrow("Unknown workspace");
  });

  test("the hard lifetime ends even an active command and frees the workspace", async () => {
    const path = join(root, "single.sock");
    const single = await startSidecar({
      socketPath: path, workRoot: join(root, "single"), workspaceTtlMs: 300,
    });
    try {
      const client = createSidecarBackend(path, { acquireTimeoutMs: 0 });
      const job = await client.createWorkspace();
      await expect(client.createWorkspace()).rejects.toThrow("busy");
      expect(await exec(job, "sleep 30")).toMatchObject({ exitCode: null, timedOut: false });
      await Bun.sleep(200);
      expect(await readdir(join(root, "single"))).toEqual([]);
      await (await client.createWorkspace()).dispose();
    } finally {
      await single.stop();
    }
  });

  test("a failed early read does not poison later exec calls, and duplicate uploads return 409 and refund quota", async () => {
    const path = join(root, "upload-fail.sock");
    const srv = await startSidecar({
      socketPath: path, workRoot: join(root, "upload-fail"), maxWorkspaceUploadBytes: 10,
    });
    try {
      const client = createSidecarBackend(path);
      const job = await client.createWorkspace();
      try {
        await job.writeFile("/work/in/01.txt", Buffer.from("123456"));
        // Trigger a failing read before the first exec.
        await expect(job.readFile("/work/in/missing.txt", { maxBytes: 100 })).rejects.toThrow("No such file");
        // Exec must still succeed cleanly.
        expect(await exec(job, "cat in/01.txt")).toMatchObject({ exitCode: 0, output: "123456" });
        // Duplicate filename returns 409 and refunds quota so another 4-byte upload still fits.
        await expect(job.writeFile("/work/in/01.txt", Buffer.from("abcd"))).rejects.toMatchObject({ status: 409 });
        await job.writeFile("/work/in/02.txt", Buffer.from("abcd"));
        expect(await exec(job, "cat in/02.txt")).toMatchObject({ exitCode: 0, output: "abcd" });
      } finally {
        await job.dispose();
      }
    } finally {
      await srv.stop();
    }
  });
});

describe("Pi tools on the sandbox", () => {
  test("the output notice distinguishes a capped saved file from a complete copy", async () => {
    const target = await workspace();
    const tools = piTools(target);
    const result = textOf(await tools.bash("head -c 16777217 /dev/zero"));
    expect(result).toContain("Saved file truncated at 16 MB");
    expect((await exec(target, "stat -c %s .output/*.log")).output.trim()).toBe("16777216");
    expect(textOf(await tools.bash("seq 1 20000"))).not.toContain("Saved file truncated");
  });

  test("large and binary output never spills to the bot's temp directory", async () => {
    const tools = piTools(await workspace());
    const before = await piTempFiles();
    // Random bytes grow about threefold when decoded, so 40 KB raw would pass Pi's 50 KB limit.
    for (const command of ["seq 1 20000", "head -c 40000 /dev/urandom", "yes '' | head -n 5000"]) {
      const result = await tools.bash(command);
      expect(textOf(result)).toContain("[Output truncated");
      expect(textOf(result)).toContain("/work/.output/");
      expect(result.details?.fullOutputPath).toBeUndefined();
    }
    expect(await piTempFiles()).toEqual(before);
  });

  test("timeouts and aborts produce Pi's own wording, with partial output", async () => {
    const tools = piTools(await workspace(), { maxCommandTimeoutSeconds: 0.3 });
    await expect(tools.bash("echo partial; sleep 30", 60)).rejects.toThrow(/partial[^]*Command timed out after 0.3 seconds/);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await expect(tools.bash("sleep 30", 60, controller.signal)).rejects.toThrow("Command aborted");
  });

  test("read rejects paths outside the sandbox, including ones Pi expands on the host", async () => {
    const target = await workspace();
    await exec(target, "ln -s /etc/hostname escape; echo hello > ok");
    const tools = piTools(target);
    expect(textOf(await tools.read("/work/ok"))).toContain("hello");
    expect(textOf(await tools.read("ok"))).toContain("hello");
    for (const path of ["/etc/passwd", "../etc/passwd", "~/.bashrc", "/work/escape"]) {
      await expect(tools.read(path)).rejects.toThrow("outside /work");
    }
  });

  poppler("an oversized PNG is refused with a downscale hint, and the bounded one is read unchanged", async () => {
    const target = await workspace();
    await target.writeFile("/work/in/01.pdf", syntheticPdf([{ lines: ["page"], images: [64] }]));
    await exec(target, "pdftoppm -cropbox -png -singlefile -r 300 in/01.pdf out/big; pdftoppm -cropbox -png -singlefile -scale-to 1568 in/01.pdf out/ok; printf 'GIF89a..' > out/a.gif");
    const tools = piTools(target, { maxImageReads: 1 });
    const bytes = await target.readFile("/work/out/big.png", { maxBytes: 5_000_000 });
    expect(Math.max(bytes.readUInt32BE(16), bytes.readUInt32BE(20))).toBeGreaterThan(1_600);
    await expect(tools.read("/work/out/big.png")).rejects.toThrow(/1600 px[^]*Downscale it inside the sandbox/);
    await expect(tools.read("/work/out/a.gif")).rejects.toThrow("Convert to a PNG");

    const { content } = await tools.read("/work/out/ok.png");
    const original = await target.readFile("/work/out/ok.png", { maxBytes: 5_000_000 });
    expect(content[1]).toEqual({ type: "image", mimeType: "image/png", data: original.toString("base64") });
    await expect(tools.read("/work/out/ok.png")).rejects.toThrow("Image limit reached");
  });

  test("tailText cuts on a character boundary", () => {
    expect(tailText("é".repeat(10), 5)).toBe("éé");
    expect(tailText("a\nb\nc", 100, 2)).toBe("b\nc");
  });
});

const bash = (command: string): FakeToolCall => ({ name: "bash", args: { command } });

/** `shellRoot` is "" for relative shell paths, or "/work/" where the container provides a real /work. */
async function expectPdfRun(target: SandboxBackend, shellRoot: string) {
  const fake = startFakeModel((turn) => [
    [bash(`pdftotext ${shellRoot}in/01.pdf - && pdftoppm -cropbox -png -scale-to 1568 ${shellRoot}in/01.pdf ${shellRoot}out/page && ls out`)],
    [{ name: "read", args: { path: "/work/out/page-1.png" } }],
    "The page says SYNTHETIC-MARKER and shows a gray square.",
  ][turn - 1] ?? "unexpected extra turn");
  try {
    const result = await runSandboxedPiSubagent({
      backend: target, model: fake.model, prompt: "Describe the staged PDF.",
      files: [{ path: "/work/in/01.pdf", bytes: syntheticPdf([{ lines: ["SYNTHETIC-MARKER"], images: [96] }]) }],
    });
    expect(result).toMatchObject({
      status: "idle", findings: "The page says SYNTHETIC-MARKER and shows a gray square.", turns: 3, toolCalls: 2,
    });
    expect(fake.requests).toHaveLength(3);
    const [first, second, third] = fake.requests;
    expect(first!.body.tools.map((t: any) => t.function.name).sort()).toEqual(["bash", "read"]);
    expect(first!.raw).not.toContain("SYNTHETIC-MARKER");
    expect(second!.raw).toContain("SYNTHETIC-MARKER");
    expect(second!.raw).toContain("page-1.png");
    expect(second!.raw).not.toContain("data:image/");
    const urls = third!.body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
      .filter((part: any) => part.type === "image_url").map((part: any) => part.image_url.url);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toStartWith("data:image/png;base64,");
    const png = Buffer.from(urls[0].split(",")[1], "base64");
    expect(Math.max(png.readUInt32BE(16), png.readUInt32BE(20))).toBe(1_568);
    for (const { body, headers } of fake.requests) {
      expect(body.provider).toBeUndefined();
      expect(JSON.stringify([...headers])).not.toContain("pi.dev");
      expect(headers.get("x-openrouter-title")).toBeNull();
    }
  } finally {
    fake.stop();
  }
}

describe("Pi v1.0.0 end to end", () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const readImage = { name: "read", args: { path: "/work/in/tiny.png" } };

  test("the read tool and session pass a tiny PNG through without automatic resizing", async () => {
    const fake = startFakeModel((turn) => turn === 1 ? [readImage] : "ok");
    const resize = spyOn(SettingsManager.prototype, "getImageAutoResize");
    try {
      await runSandboxedPiSubagent({
        backend, model: fake.model, prompt: "describe", files: [{ path: readImage.args.path, bytes: png }],
      });
      expect(fake.requests[1]!.raw).toContain("data:image/png;base64," + png.toString("base64"));
      expect(resize).toHaveBeenCalled();
      for (const result of resize.mock.results) expect(result.value).toBe(false);
    } finally {
      resize.mockRestore();
      fake.stop();
    }
  }, LONG);

  test("a PNG swapped for a BMP between detection and reading never reaches Pi as an image or the model as data", async () => {
    const bmp = Buffer.alloc(54);
    bmp.write("BM");
    bmp.writeUInt32LE(6000, 18);
    bmp.writeUInt32LE(6000, 22);
    bmp.write("private-canary", 32);
    const target = await workspace();
    const swapped: SandboxWorkspace = {
      ...target, readFile: async (_, { truncate }) => truncate ? png : bmp,
    };
    const fake = startFakeModel((turn) => turn === 1 ? [readImage] : "ok");
    try {
      await runSandboxedPiSubagent({ backend: { createWorkspace: async () => swapped }, model: fake.model, prompt: "describe" });
      const reply = fake.requests[1]!.raw;
      expect(reply).toContain("File type changed during read");
      expect(reply).not.toContain("data:image/");
      expect(reply).not.toContain("private-canary");
      expect(reply).not.toContain(bmp.toString("base64"));
    } finally {
      fake.stop();
    }
  }, LONG);

  test("detection is single-use, path-specific, and rejects text swapped for an image", async () => {
    const target = await workspace();
    const { read } = createSandboxOperations({
      ...target, readFile: async (_, { truncate }) => truncate ? Buffer.from("text") : png,
    }, DEFAULT_SANDBOX_LIMITS, new AbortController().signal);
    expect(await read.detectImageMimeType!("file")).toBeNull();
    await expect(read.readFile("other")).rejects.toThrow("not checked");
    await expect(read.readFile("file")).rejects.toThrow("File type changed");
    await expect(read.readFile("file")).rejects.toThrow("not checked");
  });

  test("waiting for a workspace does not spend the analysis deadline", async () => {
    const fake = startFakeModel(() => "ready");
    try {
      const delayed = { async createWorkspace(options: { signal?: AbortSignal } = {}) {
        await Bun.sleep(750);
        return backend.createWorkspace(options);
      } };
      const result = await runSandboxedPiSubagent({ backend: delayed, model: fake.model, prompt: "x", limits: { wallClockMs: 600 } });
      expect(result.status).toBe("idle");
    } finally {
      fake.stop();
    }
  }, LONG);

  poppler("extracts, renders, sees the page, and returns the final assistant message", async () => {
    await expectPdfRun(backend, "");
    expect(await readdir(workRoot)).toEqual([]);
  }, LONG);

  test("only the OpenRouter origin receives data_collection deny", async () => {
    const fake = startFakeModel(() => "ok");
    const original = globalThis.fetch;
    const router = "https://openrouter.ai/api/v1";
    // Exercise the actual serialized Pi request without sending anything to OpenRouter.
    globalThis.fetch = ((input: string, init?: RequestInit) =>
      original(String(input).replace(router, fake.model.baseUrl), init)) as typeof fetch;
    try {
      for (const baseUrl of [router, fake.model.baseUrl]) {
        const result = await runSandboxedPiSubagent({ backend, model: { ...fake.model, baseUrl }, prompt: "x" });
        expect(result.status).toBe("idle");
      }
      expect(fake.requests).toHaveLength(2);
      expect(fake.requests[0]!.body.provider).toEqual({ data_collection: "deny" });
      expect(fake.requests[1]!.body.provider).toBeUndefined();
    } finally {
      globalThis.fetch = original;
      fake.stop();
    }
  }, LONG);

  test("the telemetry check can fail: Pi adds its headers to this endpoint when telemetry is on", async () => {
    const fake = startFakeModel(() => "x");
    const previous = process.env["PI_TELEMETRY"];
    process.env["PI_TELEMETRY"] = "1";
    try {
      await runSandboxedPiSubagent({ backend, model: fake.model, prompt: "x" });
      expect(fake.requests[0]!.headers.get("http-referer")).toBe("https://pi.dev");
    } finally {
      if (previous === undefined) delete process.env["PI_TELEMETRY"];
      else process.env["PI_TELEMETRY"] = previous;
      fake.stop();
    }
  }, LONG);

  test("idle follow-ups reuse files and history, including a leading slash", async () => {
    const fake = startFakeModel(turn => [
      [bash("echo preserved > out/note.txt")], "created",
      [bash("cat out/note.txt in/02.txt")], "read both",
    ][turn - 1] ?? "unexpected");
    const session = await startSandboxedPiSession({
      backend, model: fake.model, prompt: "create a note", limits: { maxTurns: 4 },
      files: [{ path: "/work/in/01.pdf", bytes: Buffer.from("first") }],
    });
    try {
      expect(await session.wait(5000)).toMatchObject({ status: "idle", findings: "created", fileCount: 1 });
      await session.stageFiles([{ path: "/work/in/02.txt", bytes: Buffer.from("second") }]);
      const message = "/work/in/01.pdf check this";
      expect(await session.poke(message, 5000)).toMatchObject({
        status: "idle", findings: "read both", fileCount: 2, turns: 4, toolCalls: 2,
      });
      expect(fake.requests[2]!.raw).toContain("created");
      expect(fake.requests[2]!.body.messages.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: message }] });
      expect(fake.requests[3]!.raw).toContain("preserved\\nsecond");
      expect(await session.poke("more", 100)).toMatchObject({ status: "max_turns", findings: "" });
      expect(fake.requests).toHaveLength(4);
    } finally {
      await session.stop();
      fake.stop();
    }
  }, LONG);

  for (const message of ["focus on section 2", "/work/in/01.pdf check this"]) {
    test(`check hides intermediate output and steer reaches the next model request: ${message}`, async () => {
      const fake = startFakeModel(turn => turn === 1 ? [bash("sleep 0.6; echo private")] : "finished");
      const session = await startSandboxedPiSession({ backend, model: fake.model, prompt: "begin" });
      try {
        expect(await session.wait(100)).toMatchObject({ status: "running", findings: "", recentTools: ["bash"] });
        await expect(session.stageFiles([])).rejects.toThrow("idle");
        expect(await session.poke(message, 5000)).toMatchObject({ status: "idle", findings: "finished" });
        expect(fake.requests[1]!.body.messages.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: message }] });
      } finally {
        await session.stop();
        fake.stop();
      }
    }, LONG);
  }

  test("stop aborts an active command and immediately releases the sidecar once", async () => {
    const fake = startFakeModel(() => [bash("echo $$ > pid; exec sleep 60")]);
    const job = await workspace();
    let disposed = 0;
    const session = await startSandboxedPiSession({
      backend: { createWorkspace: async () => job }, model: fake.model, prompt: "begin",
      onDispose: () => { disposed++; },
    });
    try {
      const pid = await pidFrom(job, "pid");
      const waiting = session.wait(10_000);
      const stopped = await Promise.all([session.stop(), session.stop(), waiting]);
      expect(stopped.map(r => r.status)).toEqual(["stopped", "stopped", "stopped"]);
      expect(disposed).toBe(1);
      await expectDead(pid);
      expect(await readdir(workRoot)).toEqual([]);
      await (await createSidecarBackend(socketPath, { acquireTimeoutMs: 0 }).createWorkspace()).dispose();
      expect((await session.poke("again", 10)).status).toBe("stopped");
      expect(fake.requests).toHaveLength(1);
    } finally {
      await session.stop();
      fake.stop();
    }
  }, LONG);

  test("a plain text reply counts as the result", async () => {
    const fake = startFakeModel(() => "just text");
    try {
      expect(await runSandboxedPiSubagent({ backend, model: fake.model, prompt: "x" })).toMatchObject({ status: "idle", findings: "just text" });
    } finally {
      fake.stop();
    }
  }, LONG);

  test("aborting one wait leaves the session alive, and its deadline still expires while idle", async () => {
    const fake = startFakeModel(turn => turn === 1 ? [bash("sleep 0.2")] : "complete");
    const released = Promise.withResolvers<void>();
    const session = await startSandboxedPiSession({
      backend, model: fake.model, prompt: "start", limits: { wallClockMs: 1000 }, onDispose: released.resolve,
    });
    try {
      const waiter = new AbortController();
      const pending = session.wait(5000, waiter.signal);
      waiter.abort(new Error("stop waiting"));
      await expect(pending).rejects.toThrow("stop waiting");
      expect(await session.wait(2000)).toMatchObject({ status: "idle", findings: "complete" });
      await released.promise;
      expect(await session.poke("again", 500)).toMatchObject({ status: "timeout" });
      expect(fake.requests).toHaveLength(2);
      expect(await readdir(workRoot)).toEqual([]);
    } finally {
      await session.stop();
      fake.stop();
    }
  }, LONG);

  test("an empty follow-up cannot return stale findings", async () => {
    const fake = startFakeModel(turn => turn === 1 ? "old answer" : "   ");
    const session = await startSandboxedPiSession({ backend, model: fake.model, prompt: "begin" });
    try {
      expect(await session.wait(5000)).toMatchObject({ status: "idle", findings: "old answer" });
      expect(await session.poke("more", 5000)).toMatchObject({ status: "error", findings: "" });
    } finally {
      await session.stop();
      fake.stop();
    }
  }, LONG);

  test("turn and wall-clock limits stop the run and clean up", async () => {
    const looping = startFakeModel(() => [bash("echo again")]);
    const hanging = startFakeModel(() => Bun.sleep(30_000).then(() => "late"));
    try {
      expect(await runSandboxedPiSubagent({ backend, model: looping.model, prompt: "x", limits: { maxTurns: 2 } })).toMatchObject({ status: "max_turns", turns: 2 });
      expect(looping.requests).toHaveLength(2);
      const started = Date.now();
      expect(await runSandboxedPiSubagent({ backend, model: hanging.model, prompt: "x", limits: { wallClockMs: 1_000 } })).toMatchObject({ status: "timeout" });
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(await readdir(workRoot)).toEqual([]);
    } finally {
      looping.stop();
      hanging.stop();
    }
  }, LONG);

  test("a caller abort rejects with its reason, before the prompt or during a command", async () => {
    const fake = startFakeModel(() => [bash("sleep 60")]);
    try {
      await expect(runSandboxedPiSubagent({ backend, model: fake.model, prompt: "x", signal: AbortSignal.abort(new Error("cancelled early")) })).rejects.toThrow("cancelled early");
      expect(fake.requests).toHaveLength(0);
      const controller = new AbortController();
      const run = runSandboxedPiSubagent({ backend, model: fake.model, prompt: "x", signal: controller.signal });
      run.catch(() => {});
      while (!fake.requests.length) await Bun.sleep(20);
      await Bun.sleep(300);
      const started = Date.now();
      controller.abort(new Error("turn cancelled"));
      await expect(run).rejects.toThrow("turn cancelled");
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(fake.requests).toHaveLength(1);
      expect(await readdir(workRoot)).toEqual([]);
    } finally {
      fake.stop();
    }
  }, LONG);
});

// docker build -f Dockerfile.sandbox -t sushii-sandbox . && SANDBOX_TEST_IMAGE=sushii-sandbox bun test src/sandbox
const image = process.env["SANDBOX_TEST_IMAGE"];
describe.skipIf(!image)("hardened container", () => {
  test("isolates jobs with a persistent supervisor and runs the PDF vision flow", async () => {
    const ipc = join(root, "ipc");
    await mkdir(ipc);
    const name = `sandbox-test-${crypto.randomUUID()}`;
    function docker(...args: string[]) {
      const result = Bun.spawnSync(["docker", ...args]);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    }
    // Give the supervisor the test client's primary group so the socket stays 0660.
    const gid = process.getgid!();
    const caps = ["SETUID", "SETGID", "CHOWN", "FOWNER", "DAC_OVERRIDE", "KILL"];
    let started = false;
    try {
      docker("run", "-d", "--name", name, "--user", `0:${gid}`,
        "--network=none", "--ipc=private", "--read-only", "--cap-drop=ALL", ...caps.map((cap) => `--cap-add=${cap}`),
        "--sysctl", "kernel.shmmni=0", "--sysctl", "kernel.msgmni=0", "--sysctl", "kernel.sem=0 0 0 0",
        "--security-opt", "no-new-privileges:true", "--init=false", "--pids-limit", "256", "--memory", "1g",
        "--memory-swap", "1g", "--cpus", "1", "--tmpfs", "/sandbox:rw,noexec,nosuid,nodev,size=512m,mode=0711",
        "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777", "-v", `${ipc}:/ipc`, image!);
      started = true;
      const path = join(ipc, "sandbox.sock");
      const container = createSidecarBackend(path, { acquireTimeoutMs: 5_000 });
      const job = await container.createWorkspace();
      await expect(createSidecarBackend(path, { acquireTimeoutMs: 0 }).createWorkspace()).rejects.toThrow("busy");
      await job.writeFile("in/data.txt", Buffer.from("original"));
      const inspect = (command: string) => docker("exec", name, "sh", "-ec", command);
      const socket = "stat -c '%u:%g:%a:%i' /ipc/sandbox.sock";
      const before = inspect(socket);
      expect(before).toStartWith(`0:${gid}:660:`);
      expect(inspect("stat -c '%u:%g:%a' /ipc; bun --version")).toBe("0:0:755\n1.4.2");
      expect((await exec(job, "rm -f /ipc/sandbox.sock")).exitCode).not.toBe(0);
      expect(inspect(socket)).toBe(before);
      const connect = await exec(job, `python3 -c 'import socket; socket.socket(socket.AF_UNIX).connect("/ipc/sandbox.sock")'`);
      expect(connect.exitCode).not.toBe(0);
      expect(connect.output).toContain("[Errno 13] Permission denied");
      expect((await exec(job, "cat /proc/1/environ")).output).toContain("Permission denied");
      expect(inspect("cat /proc/1/comm")).toBe("bun");
      expect(inspect("cat /proc/1/oom_score_adj")).toBe("0");
      expect((await exec(job, "cat /proc/self/oom_score_adj")).output.trim()).toBe("1000");
      await expectShell(job);
      await job.writeFile("in/late.txt", Buffer.from("late"));
      expect((await exec(job, "stat -c '%u:%a' in/late.txt; cat in/late.txt")).output).toBe("0:444\nlate");
      expect((await exec(job, "id -u; id -G; stat -Lc '%u:%a' /work /work/out /work/in/data.txt")).output)
        .toBe("10002\n10002\n10002:700\n10002:700\n0:444\n");
      expect((await exec(job, "echo changed > in/data.txt")).exitCode).not.toBe(0);
      expect((await exec(job, "rm in/data.txt")).exitCode).not.toBe(0);
      expect((await exec(job, "cat in/data.txt")).output).toBe("original");
      const { output } = await exec(job, [
        "pwd", "grep -E '^(Cap(Eff|Prm|Inh|Amb)|NoNewPrivs)' /proc/self/status", "ls /sys/class/net", "touch /app/x 2>&1",
        "python3 -c 'import PIL, socket; socket.create_connection((\"1.1.1.1\", 443), 3)' 2>&1 | tail -1",
      ].join("\n"));
      expect(output).toStartWith("/work\n");
      for (const field of ["CapEff", "CapPrm", "CapInh", "CapAmb"]) expect(output).toMatch(new RegExp(`${field}:\\s+0+\\b`));
      expect(output).toMatch(/NoNewPrivs:\s+1/);
      expect(output).toContain("\nlo\n");
      expect(output).not.toContain("eth0");
      expect(output).toContain("Read-only file system");
      expect(output).toContain("Network is unreachable");
      inspect("touch /tmp/keep /dev/shm/keep");
      for (const command of ["ipcmk -M 1024", "ipcmk -Q", "ipcmk -S 1"]) {
        const denied = await exec(job, command);
        expect(denied.exitCode).toBe(1);
        expect(denied.output).toMatch(/No space left on device|Invalid argument/);
      }
      const modeZero = await exec(job, `python3 - <<'PY'
import ctypes, errno
libc = ctypes.CDLL(None, use_errno=True)
assert libc.shmget(0, 4096, 0o1000) == -1 and ctypes.get_errno() == errno.ENOSPC
PY`);
      expect(modeZero.exitCode).toBe(0);
      expect(inspect("ipcs")).not.toContain("worker");
      const posixQueue = await exec(job, `python3 - <<'PY'
import ctypes, os
libc = ctypes.CDLL(None)
assert libc.mq_open(b"/worker-queue", os.O_CREAT | os.O_RDWR, 0o600, None) >= 0
PY`);
      expect(posixQueue.exitCode).toBe(0);
      inspect("test -e /dev/mqueue/worker-queue");
      const daemon = await exec(job, `
        touch /tmp/leak /dev/shm/leak /work/left-behind
        mkdir /tmp/locked && touch /tmp/locked/file && chmod 1000 /tmp/locked
        setsid env -i sh -c 'echo $$ > pid; exec sleep 60' >/dev/null 2>&1 &
        while [ ! -s pid ]; do sleep 0.01; done
        cat pid
      `);
      const pid = Number(daemon.output);
      expect(pid).toBeGreaterThan(1);
      expect(inspect(`cat /proc/${pid}/comm`)).toBe("sleep");
      await job.dispose();
      expect(inspect("ipcs")).not.toContain("worker");
      inspect(`test ! -e /proc/${pid}; test ! -e /work; test ! -e /tmp/leak; test ! -e /tmp/locked; test ! -e /dev/shm/leak
        test ! -e /dev/mqueue/worker-queue
        test -f /tmp/keep; test -f /dev/shm/keep`);

      const deep = await container.createWorkspace();
      expect((await exec(deep, `python3 - <<'PY'
import os
for _ in range(5000):
    os.mkdir("d")
    os.chdir("d")
PY`)).exitCode).toBe(0);
      const cleanupStart = Date.now();
      await deep.dispose();
      const cleanupMs = Date.now() - cleanupStart;
      console.info(`Removed 5000 nested directories in ${cleanupMs} ms`);
      expect(cleanupMs).toBeLessThan(2_000);

      // Bounded, single-child succession in a detached session. A survivor would mark
      // the next workspace if it could open the synthetic input.
      const chain = await container.createWorkspace();
      const running = exec(chain, `setsid python3 - <<'PY' >/dev/null 2>&1 &
import os, time
end = time.monotonic() + 4
generation = 0
while time.monotonic() < end:
    if os.fork():
        os._exit(0)
    generation += 1
    if generation == 5:
        with open("chain-ready", "w") as f:
            f.write(str(os.getpid()))
    if os.access("/work/in/victim.txt", os.R_OK):
        open("/work/out/survivor", "w").close()
        break
PY
wait; sleep 5`);
      expect(await pidFrom(chain, "chain-ready")).toBeGreaterThan(1);
      await chain.dispose();
      expect(await running).toMatchObject({ exitCode: null, timedOut: false });
      inspect('! grep -qs "^Uid:[[:space:]]*10002[[:space:]]" /proc/[0-9]*/status');
      const victim = await container.createWorkspace();
      await victim.writeFile("in/victim.txt", Buffer.from("isolated"));
      await Bun.sleep(150);
      expect((await exec(victim, "test ! -e out/survivor && cat in/victim.txt")).output).toBe("isolated");
      await victim.dispose();

      // Simulate leftovers planted after disposal. The first acquisition must clean defensively.
      docker("exec", "-u", "10002:10002", name, "touch", "/tmp/leak", "/dev/shm/leak");
      const start = Date.now();
      for (let i = 0; i < 10; i++) {
        const next = await container.createWorkspace();
        expect((await exec(next, "test ! -e /tmp/leak && test ! -e /dev/shm/leak && test ! -e /work/left-behind && touch /tmp/leak /dev/shm/leak /work/left-behind")).exitCode).toBe(0);
        await next.dispose();
      }
      const elapsed = Date.now() - start;
      console.info(`Ten isolated jobs completed in ${elapsed} ms`);
      expect(elapsed).toBeLessThan(10_000);
      await expectPdfRun(container, "/work/");
      expect(inspect(socket)).toBe(before);
      expect(docker("inspect", "-f", "{{.RestartCount}}", name)).toBe("0");
    } catch (err) {
      if (started) console.error(docker("logs", name));
      throw err;
    } finally {
      if (started) {
        docker("stop", "-t", "3", name);
        docker("rm", "-v", name);
      }
      await rm(ipc, { recursive: true, force: true });
    }
  }, 90_000);
});
