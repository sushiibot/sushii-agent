import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkWikiPath, wikiContext } from "./toolPolicy.ts";

let root: string, repo: string, inbox: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "wiki-policy-"));
  repo = join(root, "repo");
  inbox = join(root, "inbox");
  await mkdir(repo);
  await mkdir(inbox);
  await writeFile(join(inbox, "batch.md"), "inbox");
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("only the current inbox is readable and wiki markdown writable", async () => {
  expect(await checkWikiPath(repo, inbox, "read", join(inbox, "batch.md"))).toBe(true);
  expect(await checkWikiPath(repo, inbox, "edit", join(inbox, "batch.md"))).toBe(false);
  expect(await checkWikiPath(repo, inbox, "write", "people/new page.md")).toBe(true);
  expect(await checkWikiPath(repo, inbox, "ls", ".")).toBe(true);
  for (const path of ["AGENTS.md", "dir/agents.md", "../repo2/page.md", ".git/config", ".pi/extensions/tool.md", "tool.js", "@/tmp/file.md", "file:///tmp/file.md", "~/file.md"]) {
    expect(await checkWikiPath(repo, inbox, "write", path)).toBe(false);
  }
});

test("rejects links including missing targets, linked parents and context files", async () => {
  await symlink(inbox, join(repo, "pages"));
  await symlink(join(root, "missing"), join(repo, "dangling.md"));
  await symlink(join(inbox, "batch.md"), join(repo, "AGENTS.md"));
  expect(await checkWikiPath(repo, inbox, "write", "pages/page.md")).toBe(false);
  expect(await checkWikiPath(repo, inbox, "write", "dangling.md")).toBe(false);
  expect(await checkWikiPath(repo, inbox, "read", "pages/batch.md")).toBe(false);
  expect(await wikiContext(repo)).toEqual([]);
});
