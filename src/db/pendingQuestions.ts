import { eq, lt } from "drizzle-orm";
import { getOrm } from "./index.ts";
import { pendingQuestions } from "./schema.ts";

export interface PendingQuestionRecord {
  threadId: string;
  messageId?: string;
  question: string;
  choices: string[];
  triggeredByUserId: string;
  createdAt: number;
}

function rowToRecord(row: typeof pendingQuestions.$inferSelect): PendingQuestionRecord {
  // Older records used a bare array. They remain readable but cannot authorize
  // a click because they have no binding to the Discord message that was sent.
  const data = JSON.parse(row.choices) as string[] | { choices: string[]; messageId?: string };
  return {
    threadId: row.threadId,
    messageId: Array.isArray(data) ? undefined : data.messageId,
    question: row.question,
    choices: Array.isArray(data) ? data : data.choices,
    triggeredByUserId: row.triggeredByUserId,
    createdAt: row.createdAt,
  };
}

export function savePendingQuestion(record: PendingQuestionRecord, orm = getOrm()): void {
  const values = {
    threadId: record.threadId,
    question: record.question,
    choices: JSON.stringify({ choices: record.choices, messageId: record.messageId }),
    triggeredByUserId: record.triggeredByUserId,
    createdAt: record.createdAt,
  };
  orm
    .insert(pendingQuestions)
    .values(values)
    .onConflictDoUpdate({ target: pendingQuestions.threadId, set: values })
    .run();
}

export function loadPendingQuestion(threadId: string, orm = getOrm()): PendingQuestionRecord | null {
  const row = orm.select().from(pendingQuestions).where(eq(pendingQuestions.threadId, threadId)).get();
  return row ? rowToRecord(row) : null;
}

export function deletePendingQuestion(threadId: string): void {
  const orm = getOrm();
  orm.delete(pendingQuestions).where(eq(pendingQuestions.threadId, threadId)).run();
}

export function loadAllPendingQuestions(): PendingQuestionRecord[] {
  const orm = getOrm();
  return orm.select().from(pendingQuestions).all().map(rowToRecord);
}

export function deleteStalePendingQuestions(maxAgeMs: number): void {
  const orm = getOrm();
  const cutoff = Date.now() - maxAgeMs;
  orm.delete(pendingQuestions).where(lt(pendingQuestions.createdAt, cutoff)).run();
}
