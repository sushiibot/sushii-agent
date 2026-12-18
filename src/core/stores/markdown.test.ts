import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "../../db/index.ts";
import { MarkdownMemoryStore, migrateLegacyNotes } from "./markdown.ts";
import { DiscordSpaceMemoryStore, MEMORY_LIMIT } from "./memoryStore.ts";

let root: string;
let store: MarkdownMemoryStore;
const guild = "discord:123";
const other = "discord:456";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-memory-"));
  store = new MarkdownMemoryStore(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function firstFile(scope: string): string {
  return join(root, scope, readdirSync(join(root, scope))[0]);
}

test("the disk is authoritative across manual edits, restarts and deletions", () => {
  const title = 'Triage: "What now?"';
  expect(store.upsert(guild, title, "Check the runbook.")).toEqual({ ok: true });
  const path = firstFile(guild);
  expect(statSync(join(root, guild)).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(store.search(guild, "runb")[0]?.title).toBe(title);
  const first = store.read(guild, title)!;
  store.upsert(guild, title, "Use the handbook.");
  expect(store.read(guild, title)?.createdAt).toBe(first.createdAt);
  expect(store.listTitles(guild)).toEqual([title]);
  const markdown = readFileSync(path, "utf8");
  writeFileSync(path, markdown.replace("handbook", "playbook"));
  expect(store.search(guild, "handbook")).toEqual([]);
  expect(new MarkdownMemoryStore(root).search(guild, "playbook?")[0]?.content).toBe("Use the playbook.");
  unlinkSync(path);
  expect(store.search(guild, "playbook")).toEqual([]);
  expect(store.count(guild)).toBe(0);
});

test("FTS tolerates query punctuation and scopes search to the exact requested space", () => {
  store.upsert(guild, "Workflow", "Café alerts");
  store.upsert(other, "Workflow", "Café alerts in another server");
  expect(store.search(guild, 'cafe ("OR')?.map(m => m.content)).toEqual(["Café alerts"]);
  expect(store.search(guild, "***((")).toEqual([]);
  expect(store.search(guild, "cafe", -1)).toEqual([]);
  expect(store.delete(guild, "Workflow")).toBe(true);
  expect(store.delete(guild, "Workflow")).toBe(false);
  expect(store.search(other, "alerts")).toHaveLength(1);
});

test("the server context is isolated from all normal tools", () => {
  store.setServerContext(guild, "# Server inventory");
  expect(store.getServerContext(guild)).toBe("# Server inventory");
  expect(store.getServerContext(other)).toBeNull();
  expect(store.listTitles(guild)).toEqual([]);
  expect(store.search(guild, "inventory")).toEqual([]);
  store.upsert(guild, "_context.md", "normal");
  expect(store.getServerContext(guild)).toBe("# Server inventory");
  expect(store.delete(guild, "_context.md")).toBe(true);
  expect(store.getServerContext(guild)).toBe("# Server inventory");
});

test("a title or scope cannot escape its directory or alias another key", () => {
  const title = "../../_context.md";
  store.upsert(guild, title, "original");
  for (const scope of ["../discord:123", "./discord:123", "x/../discord:123", "discord:123/"]) {
    expect(store.read(scope, title)).toBeNull();
    store.upsert(scope, title, "in " + scope);
    expect(store.read(scope, title)?.content).toBe("in " + scope);
  }
  expect(store.read(guild, title)?.content).toBe("original");
  expect(store.getServerContext(guild)).toBeNull();
  expect(() => store.search(" ", "ok")).toThrow();
});

test("symlink and hardlink substitutions fail closed for reads and writes", () => {
  store.upsert(guild, "workflow", "private");
  symlinkSync(join(root, guild), join(root, other));
  expect(() => store.read(other, "workflow")).toThrow();
  expect(() => store.upsert(other, "workflow", "wrong")).toThrow();
  expect(() => new MarkdownMemoryStore(join(root, other))).toThrow();
  expect(() => new MarkdownMemoryStore(join(root, other, "new-root"))).toThrow();
  expect(readdirSync(join(root, guild))).toHaveLength(1);
  unlinkSync(join(root, other));
  store.upsert(other, "workflow", "second");
  const path = firstFile(other);
  for (const link of [symlinkSync, linkSync]) {
    unlinkSync(path);
    link(firstFile(guild), path);
    expect(() => store.search(other, "private")).toThrow();
    expect(() => store.upsert(other, "workflow", "wrong")).toThrow();
    expect(() => store.delete(other, "workflow")).toThrow();
  }
  unlinkSync(path);
  expect(store.read(guild, "workflow")?.content).toBe("private");
});

test("invalid notes and capacity overruns cannot overwrite valid notes", () => {
  expect(store.upsert(guild, "", "x")).toHaveProperty("error");
  expect(store.upsert(guild, "one", "x".repeat(20000))).toHaveProperty("error");
  expect(store.upsert(guild, "x\ny", "x")).toHaveProperty("error");
  for (let i = 0; i < MEMORY_LIMIT; i++) store.upsert(guild, String(i), "original");
  expect(store.upsert(guild, "extra", "x")).toHaveProperty("error");
  expect(store.upsert(guild, "0", "updated")).toEqual({ ok: true });
  expect(store.read(guild, "0")?.content).toBe("updated");
  store.upsert(other, "editable", "content");
  writeFileSync(firstFile(other), "malformed");
  expect(store.listTitles(other)).toEqual([]);
  expect(store.upsert(other, "editable", "new note")).toHaveProperty("error");
});

test("verified import quarantines ambiguous keys, survives restarts and never resurrects deleted facts", () => {
  const db = new Database(":memory:");
  try {
    applySchema(db);
    const legacy = new DiscordSpaceMemoryStore(db);
    legacy.upsert("123", "title", "value");
    legacy.setServerContext("123", "server");
    legacy.upsert("T123", "slack", "unverified");
    legacy.upsert("sushii-dm-123", "dm", "unverified");
    migrateLegacyNotes(db, store);
    expect(store.getServerContext(guild)).toBeNull();
    expect(store.getServerContext("legacy:123")).toBe("server");
    expect(store.read(guild, "title")).toBeNull();
    expect(store.read("legacy:123", "title")?.content).toBe("value");
    expect(store.listTitles("slack:T123")).toEqual([]);
    expect(store.listTitles("legacy:T123")).toEqual(["slack"]);
    expect(store.listTitles("legacy:sushii-dm-123")).toEqual(["dm"]);
    store.delete("legacy:123", "title");
    store.setServerContext(guild, "updated");
    migrateLegacyNotes(db, new MarkdownMemoryStore(root));
    expect(store.read(guild, "title")).toBeNull();
    expect(store.read("legacy:123", "title")).toBeNull();
    expect(store.getServerContext(guild)).toBe("updated");
  } finally {
    db.close();
  }
});

test("an interrupted import retries without overwriting edited files or marking a conflict complete", () => {
  const db = new Database(":memory:");
  try {
    applySchema(db);
    const legacy = new DiscordSpaceMemoryStore(db);
    legacy.upsert("123", "handoff", "old");
    store.upsert("legacy:123", "handoff", "new");
    expect(() => migrateLegacyNotes(db, store)).toThrow("verify");
    expect(store.read("legacy:123", "handoff")?.content).toBe("new");
    store.delete("legacy:123", "handoff");
    migrateLegacyNotes(db, store);
    expect(store.read("legacy:123", "handoff")?.content).toBe("old");
  } finally {
    db.close();
  }
});

test("unbounded legacy rows stay in SQLite without blocking valid imports or entering recall", () => {
  const db = new Database(":memory:");
  try {
    applySchema(db);
    const legacy = new DiscordSpaceMemoryStore(db);
    legacy.upsert("123", "multi\nline", "case #12");
    legacy.upsert("123", "long", "x".repeat(17000));
    legacy.upsert("123", "blank", "");
    legacy.upsert("123", "valid", "a reference");
    legacy.upsert("123", "a\u2028b\u2029c", "unicode");

    legacy.setServerContext("123", "x".repeat(17000));
    migrateLegacyNotes(db, store);
    expect(legacy.count("123")).toBe(5);
    expect(store.listTitles(guild)).toEqual([]);
    expect(store.read("legacy:123", "a\u2028b\u2029c")?.content).toBe("unicode");
    expect(store.read("legacy:123", "valid")?.content).toBe("a reference");
    expect(store.getServerContext(guild)).toBeNull();
  } finally { db.close(); }
});
