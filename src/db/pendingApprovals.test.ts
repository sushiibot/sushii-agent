import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { applySchema } from "./index.ts";
import * as schema from "./schema.ts";
import {
  claimApproval,
  expireDueApprovals,
  finishApproval,
  getApproval,
  insertApproval,
  listPendingApprovals,
  markInterruptedApprovals,
  newApprovalId,
  rejectApproval,
  setApprovalMessageId,
} from "./pendingApprovals.ts";
import type { OpResult, StoredApproval } from "../surfaces/discord/actions/types.ts";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

let dir: string;
let db: Database;
let orm: ReturnType<typeof applySchema>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pending-approvals-"));
  db = new Database(join(dir, "test.db"));
  db.exec("PRAGMA journal_mode = WAL");
  orm = applySchema(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function approval(over: Partial<StoredApproval> = {}): StoredApproval {
  return {
    id: newApprovalId(),
    guildId: "guild",
    threadId: "thread",
    messageId: null,
    requesterId: "requester",
    requesterTainted: false,
    batch: {
      ops: [{
        index: 0,
        op: { kind: "channel.create", name: "news", type: "text", ref: "news" } as never,
        summary: "**Create #news**",
        detail: [{ kind: "diff", title: "Permissions", lines: ["+ View Channel", "  unchanged"] }],
        required: [{ scope: { kind: "guild" }, permissions: ["ManageChannels"] }],
        toggled: [],
        warnings: [{ kind: "many_channels", text: "touches \"many\" channels ✨" }],
        dependsOn: [],
        snapshot: { nested: { list: [1, null, "x"] } },
      }],
      required: [{ scope: { kind: "channel", channelId: "123" }, permissions: ["ManageRoles"] }],
      warnings: [],
      preparedAt: NOW - 1,
    },
    status: "pending",
    results: null,
    decidedBy: null,
    createdAt: NOW,
    expiresAt: NOW + HOUR,
    decidedAt: null,
    ...over,
  };
}

describe("pending approvals store", () => {
  test("round-trips a stored approval with its JSON intact", () => {
    const a = approval({ requesterTainted: true });
    insertApproval(a, orm);
    expect(getApproval(a.id, orm)).toEqual(a);
    expect(getApproval("missing", orm)).toBeNull();

    setApprovalMessageId(a.id, "msg-1", orm);
    expect(getApproval(a.id, orm)?.messageId).toBe("msg-1");
  });

  test("claim succeeds once and a second claim returns null", () => {
    const a = approval();
    insertApproval(a, orm);
    const claimed = claimApproval(a.id, "mod-1", NOW + 1, orm);
    expect(claimed).toMatchObject({ id: a.id, status: "applying", decidedBy: "mod-1", decidedAt: NOW + 1 });
    expect(claimApproval(a.id, "mod-2", NOW + 2, orm)).toBeNull();
    expect(getApproval(a.id, orm)?.decidedBy).toBe("mod-1");
  });

  test("claim and reject fail on an expired or unknown approval", () => {
    const a = approval();
    insertApproval(a, orm);
    expect(claimApproval(a.id, "mod", a.expiresAt, orm)).toBeNull();
    expect(rejectApproval(a.id, "mod", a.expiresAt + 1, orm)).toBeNull();
    expect(claimApproval("nope", "mod", NOW, orm)).toBeNull();
    expect(getApproval(a.id, orm)?.status).toBe("pending");
  });

  test("reject vs claim from separate connections: exactly one wins", () => {
    const other = drizzle({ client: new Database(join(dir, "test.db")), schema });
    try {
      for (let i = 0; i < 20; i++) {
        const a = approval();
        insertApproval(a, orm);
        const [first, second] = i % 2 === 0 ? [orm, other] : [other, orm];
        const claimed = claimApproval(a.id, "approver", NOW + 1, first);
        const rejected = rejectApproval(a.id, "rejecter", NOW + 1, second);
        expect(claimed?.status).toBe("applying");
        expect(rejected).toBeNull();

        const b = approval();
        insertApproval(b, orm);
        expect(rejectApproval(b.id, "rejecter", NOW + 1, second)?.status).toBe("rejected");
        expect(claimApproval(b.id, "approver", NOW + 1, first)).toBeNull();
      }
    } finally {
      other.$client.close();
    }
  });

  test("finish only transitions from applying", () => {
    const results: OpResult[] = [
      { index: 0, status: "applied", createdId: "999", note: "ok" },
      { index: 1, status: "skipped", dependsOn: 0 },
    ];
    const pending = approval();
    insertApproval(pending, orm);
    finishApproval(pending.id, "applied", results, NOW + 5, orm);
    expect(getApproval(pending.id, orm)).toMatchObject({ status: "pending", results: null });

    const rejected = approval();
    insertApproval(rejected, orm);
    rejectApproval(rejected.id, "mod", NOW + 1, orm);
    finishApproval(rejected.id, "failed", results, NOW + 5, orm);
    expect(getApproval(rejected.id, orm)?.status).toBe("rejected");

    const applying = approval();
    insertApproval(applying, orm);
    claimApproval(applying.id, "mod", NOW + 1, orm);
    finishApproval(applying.id, "partial", results, NOW + 5, orm);
    expect(getApproval(applying.id, orm)).toMatchObject({ status: "partial", results, decidedBy: "mod" });
    finishApproval(applying.id, "applied", [], NOW + 6, orm);
    expect(getApproval(applying.id, orm)?.status).toBe("partial");
  });

  test("lists only live pending approvals for the guild, newest first", () => {
    const older = approval({ createdAt: NOW - 2 });
    const newer = approval({ createdAt: NOW - 1 });
    const expired = approval({ expiresAt: NOW });
    const otherGuild = approval({ guildId: "other" });
    const claimed = approval();
    for (const a of [older, newer, expired, otherGuild, claimed]) insertApproval(a, orm);
    claimApproval(claimed.id, "mod", NOW - 1, orm);
    expect(listPendingApprovals("guild", NOW, orm).map((a) => a.id)).toEqual([newer.id, older.id]);
  });

  test("expiry sweep transitions due pending rows and returns them", () => {
    const due = approval({ expiresAt: NOW });
    const live = approval({ expiresAt: NOW + 1 });
    const applying = approval({ expiresAt: NOW + 1 });
    for (const a of [due, live, applying]) insertApproval(a, orm);
    claimApproval(applying.id, "mod", NOW - 1, orm);

    const swept = expireDueApprovals(NOW, orm);
    expect(swept.map((a) => a.id)).toEqual([due.id]);
    expect(swept[0]!.status).toBe("expired");
    expect(getApproval(due.id, orm)?.status).toBe("expired");
    expect(getApproval(live.id, orm)?.status).toBe("pending");
    expect(getApproval(applying.id, orm)?.status).toBe("applying");
    expect(claimApproval(due.id, "mod", NOW - 1, orm)).toBeNull();
    expect(expireDueApprovals(NOW, orm)).toEqual([]);
  });

  test("interrupted recovery moves applying rows only", () => {
    const applying = approval();
    const pending = approval();
    insertApproval(applying, orm);
    insertApproval(pending, orm);
    claimApproval(applying.id, "mod", NOW + 1, orm);

    const interrupted = markInterruptedApprovals(orm);
    expect(interrupted.map((a) => [a.id, a.status])).toEqual([[applying.id, "interrupted"]]);
    expect(getApproval(pending.id, orm)?.status).toBe("pending");
    expect(markInterruptedApprovals(orm)).toEqual([]);
  });

  test("ids are 10 base36 characters", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newApprovalId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[0-9a-z]{10}$/);
  });
});
