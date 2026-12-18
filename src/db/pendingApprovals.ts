import { and, desc, eq, gt, lte } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { getOrm } from "./index.ts";
import * as schema from "./schema.ts";
import { pendingApprovals } from "./schema.ts";
import type { ApprovalStatus, OpResult, PreparedBatch, StoredApproval } from "../surfaces/discord/actions/types.ts";

type Orm = BunSQLiteDatabase<typeof schema>;
type Row = typeof pendingApprovals.$inferSelect;

function rowToApproval(row: Row): StoredApproval {
  return {
    id: row.id,
    guildId: row.guildId,
    threadId: row.threadId,
    messageId: row.messageId,
    requesterId: row.requesterId,
    requesterTainted: row.requesterTainted !== 0,
    batch: JSON.parse(row.batch) as PreparedBatch,
    status: row.status as ApprovalStatus,
    results: row.results === null ? null : (JSON.parse(row.results) as OpResult[]),
    decidedBy: row.decidedBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    decidedAt: row.decidedAt,
  };
}

function single(rows: Row[]): StoredApproval | null {
  return rows.length === 1 ? rowToApproval(rows[0]!) : null;
}

export function insertApproval(a: StoredApproval, orm: Orm = getOrm()): void {
  orm
    .insert(pendingApprovals)
    .values({
      id: a.id,
      guildId: a.guildId,
      threadId: a.threadId,
      messageId: a.messageId,
      requesterId: a.requesterId,
      requesterTainted: a.requesterTainted ? 1 : 0,
      batch: JSON.stringify(a.batch),
      status: a.status,
      results: a.results === null ? null : JSON.stringify(a.results),
      decidedBy: a.decidedBy,
      createdAt: a.createdAt,
      expiresAt: a.expiresAt,
      decidedAt: a.decidedAt,
    })
    .run();
}

export function getApproval(id: string, orm: Orm = getOrm()): StoredApproval | null {
  const row = orm.select().from(pendingApprovals).where(eq(pendingApprovals.id, id)).get();
  return row ? rowToApproval(row) : null;
}

export function setApprovalMessageId(id: string, messageId: string, orm: Orm = getOrm()): void {
  orm.update(pendingApprovals).set({ messageId }).where(eq(pendingApprovals.id, id)).run();
}

// A single conditional UPDATE is the lock: of concurrent callers, only one sees status='pending'.
function decide(id: string, to: "applying" | "rejected", decidedBy: string, now: number, orm: Orm): StoredApproval | null {
  const rows = orm
    .update(pendingApprovals)
    .set({ status: to, decidedBy, decidedAt: now })
    .where(and(eq(pendingApprovals.id, id), eq(pendingApprovals.status, "pending"), gt(pendingApprovals.expiresAt, now)))
    .returning()
    .all();
  return single(rows);
}

export function claimApproval(id: string, decidedBy: string, now: number, orm: Orm = getOrm()): StoredApproval | null {
  return decide(id, "applying", decidedBy, now, orm);
}

export function rejectApproval(id: string, decidedBy: string, now: number, orm: Orm = getOrm()): StoredApproval | null {
  return decide(id, "rejected", decidedBy, now, orm);
}

export function finishApproval(
  id: string,
  status: "applied" | "partial" | "failed",
  results: OpResult[],
  now: number,
  orm: Orm = getOrm(),
): void {
  orm
    .update(pendingApprovals)
    .set({ status, results: JSON.stringify(results), decidedAt: now })
    .where(and(eq(pendingApprovals.id, id), eq(pendingApprovals.status, "applying")))
    .run();
}

export function listPendingApprovals(guildId: string, now = Date.now(), orm: Orm = getOrm()): StoredApproval[] {
  return orm
    .select()
    .from(pendingApprovals)
    .where(and(eq(pendingApprovals.guildId, guildId), eq(pendingApprovals.status, "pending"), gt(pendingApprovals.expiresAt, now)))
    .orderBy(desc(pendingApprovals.createdAt))
    .all()
    .map(rowToApproval);
}

export function expireDueApprovals(now: number, orm: Orm = getOrm()): StoredApproval[] {
  return orm
    .update(pendingApprovals)
    .set({ status: "expired" })
    .where(and(eq(pendingApprovals.status, "pending"), lte(pendingApprovals.expiresAt, now)))
    .returning()
    .all()
    .map(rowToApproval);
}

export function markInterruptedApprovals(orm: Orm = getOrm()): StoredApproval[] {
  return orm
    .update(pendingApprovals)
    .set({ status: "interrupted" })
    .where(eq(pendingApprovals.status, "applying"))
    .returning()
    .all()
    .map(rowToApproval);
}

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
// Largest multiple of 36 below 256; bytes at or above it are rejected to avoid modulo bias.
const BYTE_LIMIT = 252;

export function newApprovalId(): string {
  let id = "";
  const buf = new Uint8Array(16);
  while (id.length < 10) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < BYTE_LIMIT) id += ID_ALPHABET[b % 36];
      if (id.length === 10) break;
    }
  }
  return id;
}
