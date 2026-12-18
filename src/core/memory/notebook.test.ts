import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../contracts.ts";
import { MarkdownMemoryStore } from "../stores/markdown.ts";
import { CORE_PROFILE_TITLE } from "../stores/index.ts";
import { memoryEntry, updateServerContextEntry } from "../tools/portable/tools.ts";
import { notebookKey, recallNotebook, RecentRecall, type Notebook } from "./notebook.ts";

const ref = { surface: "discord" as const, spaceId: "42", conversationId: "thread" };
let store: MarkdownMemoryStore;
let book: Notebook;
let ctx: ToolContext;
beforeEach(() => {
  store = new MarkdownMemoryStore(mkdtempSync(join(tmpdir(), "notebook-")));
  book = { key: "discord:42", private: false, editable: true, scan: false, authored: "How do we escalate?", included: [], hasContext: false };
  ctx = { memory: store, notebook: book, space: ref, owner: { surface: "discord", userId: "a", username: "a" } } as unknown as ToolContext;
});
afterEach(() => rmSync(store.root, { recursive: true, force: true }));

test("shared across speakers, isolated across guilds, surfaces and DMs", () => {
  expect(notebookKey(ref, "a", false)).toBe(notebookKey(ref, "b", false));
  for (const key of [notebookKey(ref, "a", true), notebookKey({ ...ref, spaceId: "43" }, "a", false),
    notebookKey({ ...ref, surface: "slack" }, "a", false)]) expect(key).not.toBe(book.key);
  expect(notebookKey({ ...ref, privacyUnverified: true }, "a", true)).toBeUndefined();
  store.upsert(book.key, CORE_PROFILE_TITLE, "private preference");
  store.upsert(book.key, "Overview", "team practice");
  store.upsert("discord:43", "Overview", "wrong guild");
  const result = recallNotebook(store, book);
  expect(result).toContain("team practice");
  expect(result).not.toContain("wrong guild");
  expect(result).not.toContain("private preference");
});

test("overview and keyword matches stay bounded, with inspectable titles", async () => {
  for (let i = 0; i < 8; i++) store.upsert(book.key, "Other " + i, "x".repeat(800));
  store.upsert(book.key, "Overview", "overview");
  store.upsert(book.key, "Escalate", "use review channel");
  store.setServerContext(book.key, "directory");
  const block = recallNotebook(store, book)!;
  expect(block).toContain("use review channel");
  expect(block.length).toBeLessThan(1500);
  const result = await memoryEntry.execute({ action: "inspect" }, ctx);
  expect(JSON.parse(result.content)).toMatchObject({ injectedTitles: ["Overview", "Escalate"], directoryIncluded: true });
});

const proposal = { action: "write", title: "Appeals", content: "Use the appeal form." };
test("approval binds the exact change and edits compare the original after approval", async () => {
  book.confirm = async (id, change) => {
    expect(id).toBe("a");
    expect(change).toMatchObject({ title: proposal.title, before: null, after: proposal.content });
    return true;
  };
  await memoryEntry.execute(proposal, ctx);
  expect(store.read(book.key, "Appeals")?.content).toBe(proposal.content);
  book.confirm = async () => {
    store.upsert(book.key, "Appeals", "updated by second mod");
    return true;
  };
  await memoryEntry.execute({ ...proposal, action: "delete" }, ctx);
  expect(store.read(book.key, "Appeals")?.content).toBe("updated by second mod");
  book.confirm = async () => true;
  await memoryEntry.execute({ ...proposal, action: "delete" }, ctx);
  expect(recallNotebook(store, book)).toBeUndefined();
});

test("unapproved, mixed-author, incident-specific or revoked proposals never save", async () => {
  await memoryEntry.execute(proposal, ctx);
  book.confirm = async () => false;
  await memoryEntry.execute(proposal, ctx);
  book.confirm = async () => true;
  for (const content of ["Case #1234", "User was banned", "<@12345> is bad", "password: secret"]) {
    await memoryEntry.execute({ ...proposal, content }, ctx);
  }
  book.editable = false;
  await memoryEntry.execute(proposal, ctx);
  book.editable = true;
  ctx.owner = null;
  await memoryEntry.execute(proposal, ctx);
  expect(store.count(book.key)).toBe(0);
});

test("normal turns cannot rewrite the directory and scans cannot replace one", async () => {
  await updateServerContextEntry.execute({ content: "no" }, ctx);
  expect(store.getServerContext(book.key)).toBeNull();
  book.scan = true;
  await updateServerContextEntry.execute({ content: "first" }, ctx);
  await updateServerContextEntry.execute({ content: "second" }, ctx);
  expect(store.getServerContext(book.key)).toBe("first");
});

test("confirmed procedures may reference channels and roles, including conditional moderation steps", async () => {
  book.confirm = async () => true;
  const content = "When a user is banned, post in c:123456789012345678 or <#123456789012345678> and ping <@&123456789012345678>.";
  await memoryEntry.execute({ ...proposal, content }, ctx);
  expect(store.read(book.key, proposal.title)?.content).toBe(content);
});

test("confirmed directory corrections and deletion use the same review as notes", async () => {
  store.setServerContext(book.key, "outdated");
  book.confirm = async () => true;
  await memoryEntry.execute({ ...proposal, title: "Server directory" }, ctx);
  expect(store.getServerContext(book.key)).toBe(proposal.content);
  await memoryEntry.execute({ action: "delete", title: "Server directory" }, ctx);
  expect(store.getServerContext(book.key)).toBe("");
  expect(recallNotebook(store, book)).toBeUndefined();
});

test("existing titles retain whitespace and can be forgotten even over the new-note limit", async () => {
  const title = " " + "x".repeat(150) + " ";
  store.upsert(book.key, title, "old note");
  book.confirm = async () => true;
  await memoryEntry.execute({ title, action: "delete" }, ctx);
  expect(store.read(book.key, title)).toBeNull();
});

test("a long directory can be corrected without losing channels", async () => {
  const lines = Array.from({ length: 60 }, (_, i) => "Room " + i + " c:123456789012345678").join("\n");
  const content = lines.replace("Room 0", "Announcements");
  store.setServerContext(book.key, lines);
  book.confirm = async () => true;
  await memoryEntry.execute({ action: "write", title: "Server directory", content }, ctx);
  expect(store.getServerContext(book.key)).toBe(content);
});

test("procedures with links can include conditional enforcement guidance", async () => {
  book.confirm = async () => true;
  for (const content of ["If someone was warned before, review msg:123456789012345678/123456789012345678",
    "After a member is muted, log it in https://discord.com/channels/123456789012345678/123456789012345678",
    "Appeals from anyone who was banned go to admins"]) {
    await memoryEntry.execute({ ...proposal, content }, ctx);
    expect(store.read(book.key, proposal.title)?.content).toBe(content);
  }
});

test("a follow-up can inspect the actual previous injection and cannot bring deleted content back", async () => {
  const recent = new RecentRecall();
  for (let i = 0; i < 22; i++) store.upsert(book.key, "Unrelated " + i, "other");
  store.upsert(book.key, "Appeal process", "Use the form.");
  book.authored = "appeals";
  const first = recallNotebook(store, book)!;
  expect(first).toContain("Use the form.");
  expect(JSON.parse(first).index).toContain("/memory/conventions/Appeal process.md");
  recent.record("thread", book);
  expect(recent.get("other")).toBeUndefined();
  book.previous = recent.get("thread");
  book.authored = "";
  expect(recallNotebook(store, book)).toContain("Use the form.");
  store.delete(book.key, "Appeal process");
  book.authored = "What notes did you use?";
  expect(recallNotebook(store, book)).not.toContain("Use the form.");
  const inspected = JSON.parse((await memoryEntry.execute({ action: "inspect" }, ctx)).content);
  expect(inspected.previousTurn.injectedTitles).toEqual(["Appeal process"]);
  expect(inspected.injectedTitles).toEqual([]);
  recent.record("thread", book, true);
  expect(recent.get("thread")).toBeUndefined();
});

test("only a new, explicit workflow can bypass the confirmation preview", async () => {
  let saves = 0, previews = 0;
  book.save = async () => { saves++; return true; };
  book.confirm = async () => { previews++; return false; };
  const write = () => memoryEntry.execute({ action: "write", title: "Translations", content: "Route translation requests to Orchid." }, ctx);
  await write();
  book.authored = "Remember for the server that translation requests go to Orchid.";
  expect((await write()).content).toContain("Undo");
  store.upsert(book.key, "Translations", "Previous procedure.");
  await write();
  expect([saves, previews]).toEqual([1, 2]);
});

test("history remains searchable but never enters recall or follow-up context", async () => {
  const title = "History · Appeals";
  store.upsert(book.key, title, "Previously used Orchid for appeals.");
  store.upsert(book.key, "Historical discussion index", "Older search terms");
  book.authored = "Which appeals process?";
  book.previous = { at: Date.now(), injectedTitles: [title], directoryIncluded: false };
  const block = recallNotebook(store, book)!;
  expect(JSON.parse(block).historicalCount).toBe(2);
  expect(block).not.toContain("Orchid");
  expect(block).not.toContain(title);
  expect(book.included).toEqual([]);
  expect((await memoryEntry.execute({ action: "read", query: "appeals" }, ctx)).content).toContain("Orchid");
  for (let i = 0; i < 8; i++) store.upsert(book.key, "History · Appeals " + i, "Appeals appeals");
  for (let i = 0; i < 5; i++) store.upsert(book.key, "Current " + i, "Details");
  store.upsert(book.key, "Active", "Use Cedar for appeals.");
  expect(recallNotebook(store, book)).toContain("Cedar");
  expect(book.included).toEqual(["Active"]);
});

test("path index shows topics, search provides excerpts, read is recorded separately", async () => {
  const title = "History · Appeals / review";
  const path = "/memory/history/Appeals %2F review.md";
  store.upsert(book.key, title, "Old Orchid workflow. Sources: msg:10/11");
  store.upsert(book.key, "Workflow · Appeals", "Current review form.");
  store.upsert(book.key, CORE_PROFILE_TITLE, "hidden");
  store.upsert("discord:99", title, "Other server");
  const preview = JSON.parse(recallNotebook(store, book)!);
  expect(preview.index).toContain(path);
  expect(preview.index).not.toContain(CORE_PROFILE_TITLE);
  expect(preview.notes).toHaveLength(1);
  expect(preview.notes[0].text).toBe("Current review form.");
  expect(JSON.stringify(preview)).not.toContain("Orchid");
  const search = JSON.parse((await memoryEntry.execute({ action: "search", path: "/memory/history/", query: "appeal" }, ctx)).content);
  expect(search.results.map((r: { path: string }) => r.path)).toEqual([path]);
  expect(search.results[0].snippet).toContain("Orchid");
  const file = JSON.parse((await memoryEntry.execute({ action: "read", path }, ctx)).content);
  expect(file.content).toBe("Old Orchid workflow. Sources: msg:10/11");
  const recent = new RecentRecall();
  recent.record("thread", book);
  expect(recent.get("thread")?.openedPaths).toEqual([path]);
  expect(recent.get("thread")?.injectedTitles).toEqual(["Workflow · Appeals"]);
});

test("a long catalog is bounded, paginated and searchable even for deep matches", async () => {
  const title = "History · Rare topic";
  store.upsert(book.key, title, "Narcissus");
  for (let i = 0; i < 45; i++) store.upsert(book.key, "History · " + "Q".repeat(80) + i, "Example");
  book.authored = "Narcissus";
  const preview = JSON.parse(recallNotebook(store, book)!);
  expect(preview.index.length).toBeLessThanOrEqual(1200);
  expect(preview.index).toContain("Rare topic.md");
  expect(preview.index).toContain("more");
  const list = async (offset: number) => JSON.parse((await memoryEntry.execute({ action: "list", path: "/memory/history", offset }, ctx)).content);
  const first = await list(0);
  expect(first.total).toBe(46);
  expect(first.nextOffset).toBe(12);
  expect((await list(12)).results[0].path).not.toBe(first.results[0].path);
  const read = async (offset: number) => JSON.parse((await memoryEntry.execute({ action: "read", path: "/memory/INDEX.md", offset }, ctx)).content);
  const index = await read(0);
  expect(index.nextOffset).toBe(4000);
  expect((index.content + (await read(4000)).content).split("\n- ")).toHaveLength(47);
});

test("scoped writable files support exact literal edits, stale checks and confirmed deletion", async () => {
  const path = "/memory/workflows/Appeals.md";
  const title = "Workflow · Appeals";
  book.confirm = async () => true;
  const call = (args: Record<string, unknown>) => memoryEntry.execute({ path, ...args }, ctx);
  await call({ action: "write", content: "Ask Team A. Then ask Team A." });
  await call({ action: "edit", old_text: "Team A", new_text: "B" });
  expect(store.read(book.key, title)?.content).toBe("Ask Team A. Then ask Team A.");
  await call({ action: "edit", old_text: "Ask Team A.", new_text: "Review $&." });
  expect(store.read(book.key, title)?.content).toBe("Review $&. Then ask Team A.");
  book.confirm = async () => { store.upsert(book.key, title, "concurrent"); return true; };
  await call({ action: "edit", old_text: "Team A", new_text: "Team B" });
  expect(store.read(book.key, title)?.content).toBe("concurrent");
  book.confirm = async () => true;
  await call({ action: "delete" });
  expect(store.read(book.key, title)).toBeNull();
});

test("no host, traversal, generated index, private or unverified file access", async () => {
  let approvals = 0;
  book.confirm = async () => { approvals++; return true; };
  for (const path of ["/etc/passwd", "/memory/../other.md", "/memory/conventions/a/b.md",
    "/memory/conventions/%2e%2e%2Fsecret.md", "/memory/conventions/__core_profile__.md",
    "/memory/INDEX.md", "/memory/history/New.md", "/memory/workflows/..\\secret.md"]) {
    await memoryEntry.execute({ action: "write", path, content: "test" }, ctx);
  }
  expect(approvals).toBe(0);
  expect(store.count(book.key)).toBe(0);
  store.upsert(book.key, "Active", "distinctive");
  for (const patch of [{ private: true }, { scan: true }, {}]) {
    ctx.notebook = { ...book, ...patch };
    if (!Object.keys(patch).length) ctx.privacyUnverified = true;
    const result = await memoryEntry.execute({ action: "read", path: "/memory/conventions/Active.md" }, ctx);
    expect(result.content).not.toContain("distinctive");
  }
});

test("matching filename and path agree, conflicting names fail closed, archive edits preserve evidence", async () => {
  book.confirm = async () => true;
  const path = "/memory/workflows/Intake.md";
  await memoryEntry.execute({ ...proposal, path }, ctx);
  expect(store.count(book.key)).toBe(0);
  await memoryEntry.execute({ ...proposal, title: "Intake", path }, ctx);
  expect(store.read(book.key, "Workflow · Intake")?.content).toBe(proposal.content);
  store.upsert(book.key, "History · Intake", "Evidence");
  await memoryEntry.execute({ action: "edit", path: "/memory/history/Intake.md", old_text: "Evidence", new_text: "Forged" }, ctx);
  expect(store.read(book.key, "History · Intake")?.content).toBe("Evidence");
});
