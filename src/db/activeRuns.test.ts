import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { purgeRetainedContent } from "./retention.ts";
import { applySchema } from "./index.ts";
import { MAX_RESUME_AGE_MS, MAX_RESUME_ATTEMPTS, purgeStaleActiveRuns, SqliteActiveRunStore } from "./activeRuns.ts";
import type { ActiveRun } from "../core/contracts.ts";

let db: Database;
let store: SqliteActiveRunStore;
beforeEach(() => {
  db = new Database(":memory:");
  applySchema(db);
  store = new SqliteActiveRunStore(db);
});
afterEach(() => db.close());

function run(id = "root", spaceId = "relay"): ActiveRun {
  const initiator = { surface: "buzz", userId: "A", username: null };
  return {
    conversation: { surface: "buzz", spaceId, conversationId: id, isPrivate: true, privacyUnverified: true },
    initiator, owner: initiator, knownUsers: [], lastUserAuthor: initiator, authoredText: "hello",
    pendingQueue: [], deliveryMeta: { channelId: "C", threadRoot: id, eventId: "E" },
    status: "running", resumeAttempts: 0, startedAt: Date.now(), updatedAt: Date.now(),
  };
}

test("migration, upsert, isolation, nullable owner, queue dates and deletion", () => {
  expect(db.query("PRAGMA index_info(active_runs_recovery)").all().map(row => (row as { name: string }).name))
    .toEqual(["surface", "status", "updated_at"]);
  const first = run();
  store.upsertActiveRun(first);
  store.upsertActiveRun(run("other", "relay2"));
  store.upsertActiveRun({ ...first, authoredText: "edited" });
  expect(store.getActiveRun("buzz:root")?.authoredText).toBe("edited");
  const other = { ...first.initiator, userId: "B" };
  const changed = {
    ...first, owner: null, knownUsers: [other], lastUserAuthor: other,
    pendingQueue: [{ author: other, conversation: first.conversation, text: "later", sentAt: new Date() }],
  };
  store.updateActiveRunCheckpoint(changed);
  expect(store.getActiveRun("buzz:root")).toEqual(changed);
  store.markActiveRunInterrupted(changed);
  expect(store.listResumableRuns("buzz", "relay")).toEqual([{ ...changed, status: "interrupted" }]);
  expect(store.listResumableRuns("slack")).toEqual([]);
  store.deleteActiveRun("buzz:root");
  expect(store.getActiveRun("buzz:root")).toBeUndefined();
  expect(store.listResumableRuns("buzz")).toHaveLength(1);
});

test("both crash and shutdown rows expire by original start time, with an inclusive ten-minute boundary", () => {
  const now = Date.now();
  const cutoff = now - MAX_RESUME_AGE_MS;
  store.upsertActiveRun({ ...run(), startedAt: cutoff - 1 });
  store.upsertActiveRun({ ...run("shutdown"), status: "interrupted", startedAt: cutoff - 1 });
  store.upsertActiveRun({ ...run("boundary"), startedAt: cutoff });
  expect(purgeStaleActiveRuns(db, now)).toBe(2);
  expect(db.query("SELECT conversation_id FROM active_runs").all()).toEqual([{ conversation_id: "boundary" }]);
});

test("claim is atomic, refreshes queued input, rejects duplicate claims and caps retries", () => {
  const original: ActiveRun = { ...run(), status: "interrupted" };
  store.upsertActiveRun(original);
  const pendingQueue = [{ author: original.initiator, conversation: original.conversation, text: "while resolving" }];
  store.updateActiveRunCheckpoint({ ...original, pendingQueue });
  const first = store.incrementResumeAttempt(original)!;
  expect(first).toMatchObject({ status: "running", resumeAttempts: 1, pendingQueue });
  expect(store.incrementResumeAttempt(original)).toBeUndefined();
  const second = store.incrementResumeAttempt(first)!;
  expect(second.resumeAttempts).toBe(MAX_RESUME_ATTEMPTS);
  expect(store.incrementResumeAttempt(second)).toBeUndefined();
  expect(db.query("SELECT * FROM active_runs").all()).toEqual([]);
});

test("a malformed checkpoint does not block other runs", () => {
  store.upsertActiveRun(run());
  store.upsertActiveRun(run("other"));
  db.run("UPDATE active_runs SET pending_queue_json = 'bad json' WHERE conversation_id = 'root'");
  expect(store.listResumableRuns("buzz").map(run => run.conversation.conversationId)).toEqual(["other"]);
});

test("hourly retention removes stale active runs even when their queue changed recently", () => {
  const now = Date.now();
  store.upsertActiveRun({ ...run(), startedAt: now - MAX_RESUME_AGE_MS - 1 });
  store.upsertActiveRun(run("fresh"));
  purgeRetainedContent(db, now);
  expect(store.getActiveRun("buzz:root")).toBeUndefined();
  expect(store.getActiveRun("buzz:fresh")).toBeDefined();
});

test("late recovery cleanup cannot delete a new request or a newer claim", () => {
  const original = run();
  store.upsertActiveRun(original);
  const claimed = store.incrementResumeAttempt(original)!;
  store.deleteActiveRun("buzz:root", original);
  expect(store.getActiveRun("buzz:root")?.resumeAttempts).toBe(1);
  const next = { ...claimed, startedAt: claimed.startedAt + 1 };
  store.upsertActiveRun(next);
  store.deleteActiveRun("buzz:root", claimed);
  expect(store.getActiveRun("buzz:root")?.startedAt).toBe(next.startedAt);
});
