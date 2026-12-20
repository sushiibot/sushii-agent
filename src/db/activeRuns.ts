import type { Database } from "bun:sqlite";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { conversationKey, MAX_RESUME_ATTEMPTS, type ActiveRun, type ActiveRunStore, type SurfaceId } from "../core/contracts.ts";
import { getLogger } from "../logger.ts";
import { activeRuns as runs } from "./schema.ts";

export const MAX_RESUME_AGE_MS = 10 * 60 * 1000;
export { MAX_RESUME_ATTEMPTS };
const logger = getLogger("active-runs");

export function purgeStaleActiveRuns(db: Database, now = Date.now()): number {
  return db.run("DELETE FROM active_runs WHERE started_at < ?", [now - MAX_RESUME_AGE_MS]).changes;
}

function checkpoint(run: ActiveRun) {
  return {
    ownerJson: run.owner && JSON.stringify(run.owner),
    knownUsersJson: JSON.stringify(run.knownUsers),
    authoredText: run.authoredText,
    pendingQueueJson: JSON.stringify(run.pendingQueue),
    deliveryMetaJson: JSON.stringify({ ...run.deliveryMeta, triggerImages: run.triggerImages, lastUserAuthor: run.lastUserAuthor }),
    status: run.status,
    updatedAt: run.updatedAt,
  };
}

function decode(row: typeof runs.$inferSelect): ActiveRun {
  const { surface, spaceId, conversationId, isPrivate, privacyUnverified, authoredText, status, resumeAttempts, startedAt, updatedAt } = row;
  const initiator = JSON.parse(row.initiatorJson);
  const { lastUserAuthor = initiator, triggerImages, ...deliveryMeta } = JSON.parse(row.deliveryMetaJson);
  const pendingQueue: ActiveRun["pendingQueue"] = JSON.parse(row.pendingQueueJson);
  for (const message of pendingQueue) if (message.sentAt) message.sentAt = new Date(message.sentAt);
  return {
    conversation: { surface, spaceId, conversationId, isPrivate, privacyUnverified },
    initiator, owner: row.ownerJson === null ? null : JSON.parse(row.ownerJson),
    knownUsers: JSON.parse(row.knownUsersJson), authoredText, pendingQueue,
    deliveryMeta, triggerImages, lastUserAuthor, status, resumeAttempts, startedAt, updatedAt,
  };
}

export class SqliteActiveRunStore implements ActiveRunStore {
  private readonly orm;
  constructor(private readonly db: Database) {
    this.orm = drizzle({ client: db });
  }

  transaction(fn: () => void) { this.db.transaction(fn)(); }

  upsertActiveRun(run: ActiveRun) {
    const { surface, spaceId, conversationId, isPrivate, privacyUnverified } = run.conversation;
    const values = {
      conversationKey: conversationKey(run.conversation), surface, spaceId, conversationId,
      isPrivate: !!isPrivate, privacyUnverified: !!privacyUnverified,
      initiatorJson: JSON.stringify(run.initiator), resumeAttempts: run.resumeAttempts,
      startedAt: run.startedAt, ...checkpoint(run),
    };
    this.orm.insert(runs).values(values).onConflictDoUpdate({ target: runs.conversationKey, set: values }).run();
  }

  updateActiveRunCheckpoint(run: ActiveRun) {
    this.orm.update(runs).set(checkpoint(run)).where(eq(runs.conversationKey, conversationKey(run.conversation))).run();
  }

  markActiveRunInterrupted(run: ActiveRun) {
    this.updateActiveRunCheckpoint({ ...run, status: "interrupted" });
  }

  deleteActiveRun(key: string, expected?: ActiveRun) {
    this.orm.delete(runs).where(and(
      eq(runs.conversationKey, key),
      expected && eq(runs.startedAt, expected.startedAt),
      expected && eq(runs.resumeAttempts, expected.resumeAttempts),
    )).run();
  }

  private candidate(row: typeof runs.$inferSelect): ActiveRun | undefined {
    if (row.startedAt < Date.now() - MAX_RESUME_AGE_MS) {
      logger.warn({ key: row.conversationKey, attempts: row.resumeAttempts }, "Discarding expired run");
    } else {
      try { return decode(row); }
      catch { logger.warn({ key: row.conversationKey }, "Discarding unreadable run"); }
    }
    this.deleteActiveRun(row.conversationKey);
  }

  getActiveRun(key: string) {
    const row = this.orm.select().from(runs).where(eq(runs.conversationKey, key)).get();
    return row && decode(row);
  }

  getResumableRun(key: string) {
    const row = this.orm.select().from(runs).where(eq(runs.conversationKey, key)).get();
    return row && this.candidate(row);
  }

  listResumableRuns(surface: SurfaceId, spaceId?: string) {
    // A hard crash leaves 'running' rows, a graceful interruption leaves 'interrupted'.
    const rows = this.orm.select().from(runs).where(and(eq(runs.surface, surface),
      spaceId === undefined ? undefined : eq(runs.spaceId, spaceId))).all();
    return rows.flatMap(row => this.candidate(row) ?? []);
  }

  incrementResumeAttempt(run: ActiveRun) {
    // Compare-and-swap a startup snapshot. Re-read the queue in case messages arrived
    // while the surface was fetching its channel. A second claimant cannot replay it.
    const key = conversationKey(run.conversation);
    const now = Date.now();
    const row = this.orm.update(runs).set({
      status: "running", resumeAttempts: sql`${runs.resumeAttempts} + 1`, updatedAt: now,
    }).where(and(
      eq(runs.conversationKey, key), eq(runs.spaceId, run.conversation.spaceId),
      eq(runs.startedAt, run.startedAt), eq(runs.resumeAttempts, run.resumeAttempts),
      lt(runs.resumeAttempts, MAX_RESUME_ATTEMPTS), gte(runs.startedAt, now - MAX_RESUME_AGE_MS),
    )).returning().get();
    if (row) return decode(row);
    if (run.resumeAttempts >= MAX_RESUME_ATTEMPTS || run.startedAt < now - MAX_RESUME_AGE_MS) this.deleteActiveRun(key, run);
  }
}
