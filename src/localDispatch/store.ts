import type { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { kv, localTasks, type LocalTaskStatus } from "../db/schema.ts";
import { projectInfoSchema, type ProjectInfo } from "./protocol.ts";

export type LocalTask = typeof localTasks.$inferSelect;

const PROJECTS_KEY = "local_dispatch.projects";

function ormFor(db: Database) {
  return drizzle({ client: db, schema: { localTasks, kv } });
}

export class LocalTaskStore {
  constructor(private readonly db: Database) {}

  insert(task: Omit<LocalTask, "status" | "threadId" | "result" | "createdAt" | "updatedAt"> & { threadId?: string }, now = Date.now()): LocalTask {
    const row: LocalTask = { ...task, status: "queued", threadId: task.threadId ?? null, result: null, createdAt: now, updatedAt: now };
    ormFor(this.db).insert(localTasks).values(row).run();
    return row;
  }

  get(id: string): LocalTask | undefined {
    return ormFor(this.db).select().from(localTasks).where(eq(localTasks.id, id)).get();
  }

  latestDiscord(owner: string, conversation: string): LocalTask | undefined {
    return ormFor(this.db).select().from(localTasks).where(and(
      eq(localTasks.createdBy, owner), eq(localTasks.originSurface, "discord"),
      eq(localTasks.originConversationId, conversation),
    )).orderBy(desc(localTasks.createdAt), desc(sql`rowid`)).limit(1).get();
  }

  /** Tasks the daemon may not have received yet. */
  undelivered(): LocalTask[] {
    return ormFor(this.db)
      .select()
      .from(localTasks)
      .where(inArray(localTasks.status, ["queued", "sent"]))
      .orderBy(localTasks.createdAt)
      .all();
  }

  update(id: string, patch: { status: LocalTaskStatus; threadId?: string | null; result?: string | null }, now = Date.now()): void {
    ormFor(this.db).update(localTasks).set({ ...patch, updatedAt: now }).where(eq(localTasks.id, id)).run();
  }

  /** Last project list the daemon advertised, so the tool can validate and queue while it's offline. */
  projects(): ProjectInfo[] {
    const row = ormFor(this.db).select().from(kv).where(eq(kv.key, PROJECTS_KEY)).get();
    if (!row) return [];
    const parsed = projectInfoSchema.array().safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : [];
  }

  setProjects(projects: ProjectInfo[]): void {
    const value = JSON.stringify(projects);
    ormFor(this.db).insert(kv).values({ key: PROJECTS_KEY, value }).onConflictDoUpdate({ target: kv.key, set: { value } }).run();
  }
}
