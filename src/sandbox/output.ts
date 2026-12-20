import { closeSync, constants, openSync, rmSync, writeSync } from "node:fs";

/** Pi writes bash output over 50 KB or 2000 lines to the bot's own temp directory, so stay well below both. */
export const MAX_OUTPUT_BYTES = 46_000;
export const MAX_OUTPUT_LINES = 1_750;
const TAIL_BYTES = MAX_OUTPUT_BYTES * 2;

/** The last `maxLines` lines and `maxBytes` UTF-8 bytes of `text`, cut on a character boundary. */
export function tailText(text: string, maxBytes = MAX_OUTPUT_BYTES, maxLines = MAX_OUTPUT_LINES): string {
  const lines = text.split("\n");
  const bytes = Buffer.from(lines.length > maxLines ? lines.slice(-maxLines).join("\n") : text);
  if (bytes.length <= maxBytes) return bytes.toString();
  let start = bytes.length - maxBytes;
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString();
}

/** Keeps the tail of a command's output in memory and the rest in a capped file inside the sandbox. */
export class OutputCapture {
  totalBytes = 0;
  private tail = Buffer.alloc(0);
  private fd: number | undefined;
  private fileBytes = 0;
  private fileFailed = false;

  constructor(private readonly file: string, private readonly maxFileBytes: number) {}

  push(chunk: Uint8Array): void {
    this.totalBytes += chunk.length;
    this.tail = Buffer.concat([this.tail, chunk]);
    if (this.tail.length > TAIL_BYTES * 2) this.tail = Buffer.from(this.tail.subarray(-TAIL_BYTES));
    this.writeFile(chunk.subarray(0, this.maxFileBytes - this.fileBytes));
  }

  finish(): { output: string; truncated: boolean; saved: boolean; savedBytes: number } {
    if (this.fd !== undefined) closeSync(this.fd);
    // Decode before measuring: each invalid byte becomes a three-byte replacement character.
    const decoded = this.tail.toString();
    const output = tailText(decoded);
    const truncated = this.totalBytes > this.tail.length || output.length < decoded.length;
    const saved = truncated && !this.fileFailed;
    if (!saved) rmSync(this.file, { force: true });
    return { output, truncated, saved, savedBytes: this.fileBytes };
  }

  private writeFile(chunk: Uint8Array): void {
    if (this.fileFailed || !chunk.length) return;
    try {
      this.fd ??= openSync(this.file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o444);
      const written = writeSync(this.fd, chunk);
      if (written !== chunk.length) this.fileFailed = true;
      this.fileBytes += written;
    } catch {
      // A full or tampered workspace loses the saved copy, not the command result.
      this.fileFailed = true;
    }
  }
}
