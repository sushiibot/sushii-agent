import { setTimeout as delay } from "node:timers/promises";
import { readLimitedBytes } from "../utils/pdfDownload.ts";
import { SandboxError, type SandboxBackend, type SandboxExecResult, type SandboxWorkspace } from "./types.ts";
import { workRelative } from "./workPath.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const DISPOSE_TIMEOUT_MS = 10_000;
/** Extra time for the sidecar to report a command timeout before the client gives up on it. */
const EXEC_GRACE_MS = 10_000;
const MAX_JSON_BYTES = 1024 * 1024;
const RETRY_MS = 250;

export interface SidecarBackendOptions {
  /** How long to wait for a busy or restarting sidecar. */
  acquireTimeoutMs?: number;
}

/** Talks to the sidecar over its Unix socket. The sidecar runs untrusted code, so every reply is size-capped. */
export function createSidecarBackend(socketPath: string, { acquireTimeoutMs = 30_000 }: SidecarBackendOptions = {}): SandboxBackend {
  async function request(method: string, path: string, options: { body?: BodyInit; signal?: AbortSignal; timeoutMs?: number; maxBytes?: number } = {}): Promise<Buffer> {
    const { signal, timeoutMs = REQUEST_TIMEOUT_MS, maxBytes = MAX_JSON_BYTES } = options;
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetch(`http://sandbox${path}`, {
        unix: socketPath, method, body: options.body,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        // Bun's own five-minute fetch timeout would otherwise apply.
        timeout: false,
      } as BunFetchRequestInit);
      const bytes = await readLimitedBytes(response, response.ok ? maxBytes : MAX_JSON_BYTES);
      if (response.ok) return bytes;
      let message = "Sandbox request failed.";
      try {
        message = String(JSON.parse(bytes.toString()).error ?? message);
      } catch {
        // Keep the generic message.
      }
      throw new SandboxError(message, response.status);
    } catch (err) {
      signal?.throwIfAborted();
      if (err instanceof SandboxError) throw err;
      throw new SandboxError(deadline.aborted ? "Sandbox did not respond in time." : "Sandbox is unavailable.", 502);
    }
  }

  function workspace(id: string): SandboxWorkspace {
    const base = `/workspaces/${encodeURIComponent(id)}`;
    let disposed: Promise<void> | undefined;
    return {
      id,
      async writeFile(path, bytes, signal) {
        workRelative(path);
        await request("PUT", `${base}/files?path=${encodeURIComponent(path)}`, { body: bytes as BodyInit, signal });
      },
      async readFile(path, { maxBytes, truncate, signal }) {
        workRelative(path);
        return request("POST", `${base}/read`, { body: JSON.stringify({ path, maxBytes, truncate }), signal, maxBytes });
      },
      async exec(command, { cwd, timeoutMs, signal }) {
        const body = JSON.stringify({ command, cwd, timeoutMs });
        const reply = JSON.parse((await request("POST", `${base}/exec`, { body, signal, timeoutMs: timeoutMs + EXEC_GRACE_MS })).toString()) as SandboxExecResult;
        return {
          exitCode: typeof reply.exitCode === "number" ? reply.exitCode : null,
          timedOut: reply.timedOut === true,
          output: String(reply.output),
          truncated: reply.truncated === true,
          totalBytes: Number(reply.totalBytes),
          ...(Number.isSafeInteger(reply.savedBytes) ? { savedBytes: reply.savedBytes } : {}),
          ...(typeof reply.outputPath === "string" ? { outputPath: reply.outputPath } : {}),
        };
      },
      dispose() {
        return disposed ??= request("DELETE", base, { timeoutMs: DISPOSE_TIMEOUT_MS }).then(() => {});
      },
    };
  }

  return {
    async createWorkspace({ signal } = {}) {
      const deadline = Date.now() + acquireTimeoutMs;
      for (;;) {
        try {
          return workspace(JSON.parse((await request("POST", "/workspaces", { signal })).toString()).id);
        } catch (err) {
          signal?.throwIfAborted();
          const retryable = err instanceof SandboxError && (err.status === 503 || err.status === 502);
          if (!retryable || Date.now() + RETRY_MS > deadline) throw err;
          await delay(RETRY_MS, undefined, { signal }).catch((err) => {
            signal?.throwIfAborted();
            throw err;
          });
        }
      }
    },
  };
}
