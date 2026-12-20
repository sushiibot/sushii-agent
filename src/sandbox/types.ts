/** The sandbox's working directory as callers and the model see it. Backends map it to a per-job directory. */
export const WORK_DIR = "/work";
export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

export interface SandboxExecOptions {
  /** A path under /work. */
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface SandboxExecResult {
  /** Null when a signal ended the command. */
  exitCode: number | null;
  timedOut: boolean;
  /** Tail of interleaved stdout and stderr. */
  output: string;
  truncated: boolean;
  totalBytes: number;
  /** Where the sandbox kept the longer output, when truncated. */
  outputPath?: string;
  /** Length of the saved prefix, which may itself be capped. */
  savedBytes?: number;
}

export interface SandboxReadOptions {
  maxBytes: number;
  /** Return the first `maxBytes` of a larger file instead of failing. */
  truncate?: boolean;
  signal?: AbortSignal;
}

export interface SandboxWorkspace {
  readonly id: string;
  /** Stage a new read-only file under /work/in. After the first command only direct children are allowed. */
  writeFile(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  readFile(path: string, options: SandboxReadOptions): Promise<Buffer>;
  /** Rejects with the signal's reason on abort. A timeout resolves with `timedOut`. */
  exec(command: string, options: SandboxExecOptions): Promise<SandboxExecResult>;
  /** Kills the job's processes and deletes its files. Safe to call twice. */
  dispose(): Promise<void>;
}

export interface SandboxBackend {
  createWorkspace(options?: { signal?: AbortSignal }): Promise<SandboxWorkspace>;
}

export interface SandboxLimits {
  wallClockMs: number;
  maxTurns: number;
  /** Used when the model names no timeout. */
  commandTimeoutSeconds: number;
  maxCommandTimeoutSeconds: number;
  maxImageReads: number;
  maxImageBytes: number;
  maxReadBytes: number;
  maxFindingsChars: number;
}

export interface SandboxFile {
  path: string;
  bytes: Uint8Array;
}

/** An OpenAI-compatible chat completions endpoint. The model must accept images. */
export interface SandboxModel {
  baseUrl: string;
  apiKey: string;
  id: string;
  contextWindow: number;
  maxTokens: number;
}

export class SandboxError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "SandboxError";
  }
}

/** Only allowlisted categories and numeric status codes may reach logs. */
export function sandboxErrorFields(err: unknown, signal?: AbortSignal) {
  if (signal?.aborted) return { category: "aborted" };
  if (!(err instanceof SandboxError)) return { category: "model_error" };
  const { status } = err;
  const category = status === 502 ? "socket_unavailable" : status === 503 ? "sandbox_busy" : "sandbox_error";
  return { category, status };
}
