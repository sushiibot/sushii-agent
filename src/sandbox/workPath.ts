import { posix } from "node:path";
import { SandboxError, WORK_DIR } from "./types.ts";

/** Path relative to /work, or "" for /work itself. Lexical only: the sidecar also resolves symlinks. */
export function workRelative(path: string): string {
  const absolute = posix.resolve(WORK_DIR, path);
  if (path.includes("\0") || (absolute !== WORK_DIR && !absolute.startsWith(`${WORK_DIR}/`))) {
    throw new SandboxError("Path is outside /work.", 403);
  }
  return posix.relative(WORK_DIR, absolute);
}
