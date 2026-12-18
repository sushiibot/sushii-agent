import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { MemoryEntry, SpaceMemoryStore } from "../contracts.ts";
import { MEMORY_LIMIT } from "./memoryStore.ts";

const MAX_CONTENT = 16_384;
const MAX_TITLE = 256;
const MAX_BYTES = MAX_CONTENT * 4 + 2048;
const CONTEXT = "_context.md";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function scopeName(key: string): string {
  if (!key.trim() || key.length > 1024 || Buffer.from(key).toString() !== key) throw new Error("Invalid memory scope");
  // The fallback prefix cannot occur in a literal scope. No path separators, . or .. allowed.
  return /^[a-zA-Z0-9_:-]{1,180}$/.test(key) ? key : "~" + digest(key);
}

function noteName(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48).replace(/^-|-$/g, "");
  return (slug || "note") + "--" + digest(title) + ".md";
}

function validTitle(title: string): boolean {
  return !!title.trim() && title.length <= MAX_TITLE && !/[\r\n\0]/.test(title) && Buffer.from(title).toString() === title;
}

function validBody(text: string): boolean {
  return text.length <= MAX_CONTENT && !text.includes("\0") && Buffer.from(text).toString() === text;
}

function checkDir(path: string, create: boolean): boolean {
  let stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) {
    mkdirSync(path, { mode: 0o700 });
    stat = lstatSync(path);
  }
  if (!stat) return false;
  if (!stat.isDirectory() || realpathSync(path) !== path || (stat.mode & 0o077)) {
    throw new Error("Memory directory must be private and cannot be a symlink");
  }
  return true;
}

function prepareRoot(root: string): void {
  // Check the nearest existing parent before creating anything. Recursive mkdir
  // alone would follow a symlink and could create directories outside the root.
  let ancestor = root;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  if (realpathSync(ancestor) !== ancestor) throw new Error("Unsafe memory root");
  if (ancestor !== root) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!checkDir(root, false)) throw new Error("Memory root missing");
}

function checkFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe memory file");
  return true;
}

function readDocument(path: string): { text: string; updatedAt: number } | null {
  if (!checkFile(path)) return null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw new Error("Invalid memory file");
    return { text: readFileSync(fd, "utf8"), updatedAt: Math.trunc(stat.mtimeMs) };
  } finally {
    closeSync(fd);
  }
}

function syncDir(path: string): void {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// All mutations are synchronous on the bot's single event loop. Publish complete files only.
function publish(path: string, text: string): void {
  checkFile(path);
  const dir = dirname(path);
  const tmp = join(dir, "." + randomUUID() + ".tmp");
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    syncDir(dir);
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
  }
}

function readNote(dir: string, name: string): MemoryEntry | null {
  const raw = readDocument(join(dir, name));
  if (!raw) return null;
  const header = /^---\r?\ntitle: ([^\r\n]+)\r?\ncreatedAt: (\d+)\r?\n---\r?\n/.exec(raw.text);
  if (!header) return null;
  let title: unknown;
  try { title = JSON.parse(header[1]); } catch { return null; }
  const content = raw.text.slice(header[0].length);
  if (typeof title !== "string" || !validTitle(title) || noteName(title) !== name || !validBody(content)) return null;
  return { id: parseInt(digest(title).slice(0, 13), 16), title, content, createdAt: Number(header[2]), updatedAt: raw.updatedAt };
}

/** Markdown owns the data. Search builds a transient, single-scope FTS table so even manual
 *  edits and deletions take effect immediately, without a durable secondary copy. */
export class MarkdownMemoryStore implements SpaceMemoryStore {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
    prepareRoot(this.root);
  }

  private directory(scope: string, create = false): string | null {
    if (!checkDir(this.root, false)) throw new Error("Memory root missing");
    const dir = join(this.root, scopeName(scope));
    return checkDir(dir, create) ? dir : null;
  }

  getServerContext(scope: string): string | null {
    const dir = this.directory(scope);
    if (!dir) return null;
    const doc = readDocument(join(dir, CONTEXT));
    return doc && validBody(doc.text) ? doc.text : null;
  }

  setServerContext(scope: string, content: string): void {
    if (!validBody(content)) throw new Error("Invalid server context");
    publish(join(this.directory(scope, true)!, CONTEXT), content);
  }

  private entries(scope: string): MemoryEntry[] {
    const dir = this.directory(scope);
    if (!dir) return [];
    const notes: MemoryEntry[] = [];
    for (const name of readdirSync(dir).sort()) {
      if (!/^[a-z0-9-]{1,48}--[a-f0-9]{64}\.md$/.test(name)) continue;
      const note = readNote(dir, name);
      if (note) notes.push(note);
      if (notes.length >= MEMORY_LIMIT) break;
    }
    return notes.sort((a, b) => b.updatedAt - a.updatedAt || a.id - b.id);
  }

  listTitles(scope: string): string[] {
    return this.entries(scope).map(note => note.title);
  }

  count(scope: string): number {
    return this.entries(scope).length;
  }

  read(scope: string, title: string): MemoryEntry | null {
    if (!validTitle(title)) return null;
    const dir = this.directory(scope);
    return dir ? readNote(dir, noteName(title)) : null;
  }

  search(scope: string, query: string, limit = 5): MemoryEntry[] {
    if (!Number.isFinite(limit) || limit < 1) return [];
    const terms = new Set(query.slice(0, 4096).toLowerCase().match(/[\p{L}\p{N}]+/gu));
    terms.delete("or");
    terms.delete("and");
    const expression = [...terms].filter(t => t.length <= 64).slice(0, 16).map(t => '"' + t + '"*').join(" OR ");
    if (!expression) return [];
    const notes = this.entries(scope);
    if (!notes.length) return [];
    const db = new Database(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE notes USING fts5(title, content, tokenize='porter unicode61')");
      const insert = db.prepare("INSERT INTO notes(rowid,title,content) VALUES (?,?,?)");
      db.transaction(() => notes.forEach((note, i) => insert.run(i + 1, note.title, note.content)))();
      return db.query<{ rowid: number }, [string, number]>(
        "SELECT rowid FROM notes WHERE notes MATCH ? ORDER BY bm25(notes, 2, 1), rowid LIMIT ?",
      ).all(expression, Math.min(MEMORY_LIMIT, Math.trunc(limit))).map(row => notes[row.rowid - 1]);
    } finally {
      db.close();
    }
  }

  upsert(scope: string, title: string, content: string): { ok: true } | { error: string } {
    if (!validTitle(title) || !validBody(content) || !content.trim()) return { error: "Invalid or oversized memory note" };
    const dir = this.directory(scope, true)!;
    const name = noteName(title);
    const path = join(dir, name);
    const existing = readNote(dir, name);
    if (!existing && checkFile(path)) return { error: "Invalid Markdown header. Repair the note before updating it." };
    if (!existing && this.count(scope) >= MEMORY_LIMIT) return { error: "Memory limit reached. Delete or update a note first." };
    if (existing?.content !== content) {
      publish(path, "---\ntitle: " + JSON.stringify(title) + "\ncreatedAt: " + (existing?.createdAt ?? Date.now()) + "\n---\n" + content);
    }
    return { ok: true };
  }

  delete(scope: string, title: string): boolean {
    if (!validTitle(title)) return false;
    const dir = this.directory(scope);
    if (!dir) return false;
    const path = join(dir, noteName(title));
    if (!checkFile(path)) return false;
    unlinkSync(path);
    syncDir(dir);
    return true;
  }
}

/** Restartable migration. The marker fences off the old SQLite rows after the first complete
 *  pass, including when someone later forgets the last note in a scope. Slack DMs used the
 *  same key as public channels, so never promote Slack or other ambiguous data automatically. */
export function migrateLegacyNotes(db: Database, store: MarkdownMemoryStore): void {
  if (!checkDir(store.root, false)) throw new Error("Memory root missing");
  const marker = join(store.root, ".sqlite-import-v1");
  const done = readDocument(marker);
  if (done) {
    if (done.text !== "complete\n") throw new Error("Invalid memory import marker");
    return;
  }
  // Nothing written before explicit approval is promoted into live reference data.
  const scope = (key: string) => key.length < 512 ? "legacy:" + key : "legacy-long:" + digest(key);
  let incompatible = 0;
  const notes = db.query<{ guild_id: string; title: string; content: string }, []>(
    "SELECT guild_id, title, content FROM agent_memory",
  ).all();
  for (const { guild_id, title, content } of notes) {
    const key = scope(guild_id);
    // Preserve arbitrary legacy values in the original SQLite tables. Incompatible
    // rows must not prevent other records from being archived or block startup.
    if (!store.read(key, title) && "error" in store.upsert(key, title, content)) {
      incompatible++;
      continue;
    }
    if (store.read(key, title)?.content !== content) throw new Error("Could not verify legacy note migration");
  }
  for (const { guild_id, content } of db.query<{ guild_id: string; content: string }, []>(
    "SELECT guild_id, content FROM server_context",
  ).all()) {
    const key = scope(guild_id);
    if (!validBody(content)) { incompatible++; continue; }
    if (store.getServerContext(key) === null) store.setServerContext(key, content);
    if (store.getServerContext(key) !== content) throw new Error("Could not verify legacy context migration");
  }
  if (incompatible) console.warn("Legacy records retained only in SQLite:", incompatible);
  publish(marker, "complete\n");
}
