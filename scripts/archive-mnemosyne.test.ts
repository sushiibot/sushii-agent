import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const script = readFileSync(join(import.meta.dir, "archive-mnemosyne.py"));
let root: string;
let target: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archive-test-"));
  target = join(root, "archive");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function fixture(bank: string, content: string) {
  const dir = join(root, "banks", bank);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "memory.db");
  const db = new Database(path);
  db.exec(`CREATE TABLE memories (id TEXT, content TEXT);
           CREATE TABLE working_memory (content TEXT);
           CREATE TABLE extras (value BLOB);
           CREATE VIRTUAL TABLE fts_test USING fts5(content);`);
  db.run("INSERT INTO memories VALUES ('1', ?)", [content]);
  db.exec("INSERT INTO extras VALUES (x'0001'); INSERT INTO fts_test VALUES ('index-only');");
  db.close();
  return path;
}

function run() {
  const result = spawnSync("python3", ["-", root, target], { input: script, encoding: "utf8" });
  expect(result.stdout + result.stderr).not.toContain("sensitive");
  return result;
}

test("separate banks, identical row IDs, inert text, verified digest, restrictive modes and idempotence", () => {
  const path = fixture("sensitive #1", "sensitive A\n```\n## injected\n☕");
  fixture("sensitive #2", "sensitive B");
  const source = readFileSync(path);
  const first = run();
  expect(first.status).toBe(0);
  const summary = JSON.parse(first.stdout);
  expect(summary).toMatchObject({ verified: true, banks: 2, memories: 2, rows: 4 });
  expect(run().stdout).toBe(first.stdout);
  expect(readdirSync(target)).toEqual([summary.sha256]);
  const dir = join(target, summary.sha256);
  const files = readdirSync(dir).filter(f => f.endsWith(".md"));
  expect(files).toHaveLength(2);
  for (const name of files) {
    const text = readFileSync(join(dir, name), "utf8");
    expect(text.includes("sensitive A")).not.toBe(text.includes("sensitive B"));
    expect(text).not.toContain("index-only");
    expect(text).not.toContain("\n## injected");
    expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
  }
  expect(readFileSync(path)).toEqual(source);
  writeFileSync(join(dir, files[0]), "sensitive corruption");
  expect(run().status).toBe(1);
  expect(readFileSync(join(dir, files[0]), "utf8")).toBe("sensitive corruption");
});

test("includes committed WAL rows and retains the previous snapshot when content changes", () => {
  const db = new Database(fixture("sensitive", "sensitive A"));
  try {
    db.exec("PRAGMA journal_mode=WAL; INSERT INTO working_memory VALUES ('sensitive B')");
    expect(JSON.parse(run().stdout).rows).toBe(3);
    db.exec("INSERT INTO working_memory VALUES ('sensitive C')");
    expect(JSON.parse(run().stdout).rows).toBe(4);
    expect(readdirSync(target)).toHaveLength(2);
  } finally {
    db.close();
  }
});

test("fails closed for an empty source, a corrupt bank or a symlink", () => {
  expect(run().status).toBe(1);
  const path = fixture("sensitive #1", "sensitive");
  const bad = join(root, "sensitive.db");
  writeFileSync(bad, "sensitive");
  expect(run().status).toBe(1);
  expect(readdirSync(target)).toEqual([]);
  rmSync(bad);
  symlinkSync(path, bad);
  expect(run().status).toBe(1);
  expect(readdirSync(target)).toEqual([]);
});
