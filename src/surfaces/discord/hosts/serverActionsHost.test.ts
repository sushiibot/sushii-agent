import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, type Client, type Guild } from "discord.js";
import { applySchema } from "../../../db/index.ts";
import { getApproval, insertApproval } from "../../../db/pendingApprovals.ts";
import type { Op } from "../../../core/tools/serverActions/ops.ts";
import type { prepareBatch } from "../actions/batch.ts";
import type { ActionPayload } from "../actions/layout.ts";
import { APPROVAL_TTL_MS, type PreparedBatch, type StoredApproval } from "../actions/types.ts";
import { DiscordServerActionsHost, sidebarOrder, type ServerActionsHostDeps } from "./serverActionsHost.ts";

const GUILD = "1000";
const NOW = 1_800_000_000_000;

let dir: string;
let db: Database;
let orm: ReturnType<typeof applySchema>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sa-host-"));
  db = new Database(join(dir, "test.db"));
  orm = applySchema(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const fakeGuild = { id: GUILD } as unknown as Guild;

function fakeClient(channels: Record<string, { parentId: string | null }> = {}): Client<true> {
  return {
    guilds: {
      fetch: async () => fakeGuild,
      cache: new Map([[GUILD, { channels: { cache: new Map(Object.entries(channels)) } }]]),
    },
  } as unknown as Client<true>;
}

function batchFor(ops: Op[]): PreparedBatch {
  return {
    ops: ops.map((op, index) => ({ index, op, summary: `do ${op.kind} #${index + 1}`, detail: [], required: [], toggled: [], warnings: [], dependsOn: [], snapshot: null })),
    required: [{ scope: { kind: "guild" }, permissions: ["ManageChannels"] }],
    warnings: [{ kind: "risky_grant", text: "grants **Administrator**" }],
    preparedAt: NOW,
  };
}

type Prepare = typeof prepareBatch;

function setup(opts: { prepare?: Prepare; send?: (p: ActionPayload) => Promise<{ id: string }>; channels?: Record<string, { parentId: string | null }> } = {}) {
  const sent: ActionPayload[] = [];
  const prepared: Op[][] = [];
  const prepare: Prepare =
    opts.prepare ??
    (async (_guild, ops) => {
      prepared.push(ops);
      return { ok: true, batch: batchFor(ops) };
    });
  const thread = {
    id: "thread-1",
    send: opts.send ?? (async (p: ActionPayload) => (sent.push(p), { id: "msg-1" })),
  };
  const deps: ServerActionsHostDeps = { prepareBatch: prepare, orm, now: () => NOW };
  const host = new DiscordServerActionsHost(fakeClient(opts.channels), GUILD, thread, { id: "user-1", username: "alice" }, deps);
  return { host, sent, prepared };
}

const SYNC: Op = { kind: "channel.sync", channel: "3000" };
const EDIT: Op = { kind: "channel.edit", channel: "3001", name: "x" };

describe("DiscordServerActionsHost.submit", () => {
  test("rejects an empty draft without preparing", async () => {
    const { host, prepared } = setup();
    expect(await host.submit({ ownerTainted: false })).toEqual({ errors: ["The draft is empty: add ops with the draft_* tools first."] });
    expect(prepared).toEqual([]);
  });

  test("returns prepare errors and keeps the draft", async () => {
    const { host, sent } = setup({ prepare: async () => ({ ok: false, errors: ["op 1 (channel.sync): Unknown channel 3000"] }) });
    host.addOps("draft_channel_changes", [SYNC]);
    expect(await host.submit({ ownerTainted: false })).toEqual({ errors: ["op 1 (channel.sync): Unknown channel 3000"] });
    expect(sent).toEqual([]);
    expect(host.discardDraft()).toBe(1);
  });

  test("on success inserts the approval, posts the card, stores its message id and clears the draft", async () => {
    const { host, sent, prepared } = setup();
    host.addOps("draft_channel_changes", [SYNC, EDIT]);
    const result = await host.submit({ ownerTainted: true });
    if (!("approvalId" in result)) throw new Error(`expected success, got ${JSON.stringify(result)}`);

    expect(prepared).toEqual([[SYNC, EDIT]]);
    expect(result.lines).toEqual(["do channel.sync #1", "do channel.edit #2", "Warning: grants **Administrator**"]);
    expect(result.approvalId).toMatch(/^[0-9a-z]{10}$/);

    const row = getApproval(result.approvalId, orm);
    expect(row).toMatchObject({
      guildId: GUILD,
      threadId: "thread-1",
      messageId: "msg-1",
      requesterId: "user-1",
      requesterTainted: true,
      status: "pending",
      createdAt: NOW,
      expiresAt: NOW + APPROVAL_TTL_MS,
    });
    expect(row!.batch.ops.map((p) => p.op)).toEqual([SYNC, EDIT]);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.allowedMentions).toEqual({ parse: [] });
    expect(JSON.stringify(sent[0]!.components)).toContain(`sa:${result.approvalId}:approve`);

    expect(host.discardDraft()).toBe(0);
  });

  test("refuses a batch whose card would hide op lines, without inserting or posting", async () => {
    const long = (ops: Op[]) => ({ ...batchFor(ops), ops: batchFor(ops).ops.map((p) => ({ ...p, summary: "x".repeat(900) })) });
    const { host, sent } = setup({ prepare: async (_g, ops) => ({ ok: true, batch: long(ops) }) });
    host.addOps("draft_channel_changes", [SYNC, EDIT, { kind: "channel.edit", channel: "3002", name: "y" }, { kind: "channel.edit", channel: "3003", name: "z" }, { kind: "channel.edit", channel: "3004", name: "w" }]);
    const result = await host.submit({ ownerTainted: false });
    if (!("errors" in result)) throw new Error("expected an error");
    expect(result.errors[0]).toContain("smaller batches");
    expect(sent).toEqual([]);
    expect(db.query("SELECT count(*) AS n FROM pending_approvals WHERE status = 'pending'").get()).toEqual({ n: 0 });
    expect(host.discardDraft()).toBe(5);
  });

  test("a failed card post takes the row out of pending and keeps the draft", async () => {
    const { host } = setup({ send: async () => Promise.reject(new Error("Missing Access")) });
    host.addOps("draft_channel_changes", [SYNC]);
    const result = await host.submit({ ownerTainted: false });
    expect(result).toEqual({ errors: ["Could not post the approval card: Missing Access. The draft is kept; try submit_changes again."] });
    expect(await host.listPending()).toEqual([]);
    expect(db.query("SELECT status FROM pending_approvals").all()).toEqual([{ status: "failed" }]);
    expect(host.discardDraft()).toBe(1);
  });

  test("ops drafted while submit is awaiting stay in the draft", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { host } = setup({
      prepare: async (_g, ops) => {
        await gate;
        return { ok: true, batch: batchFor(ops) };
      },
    });
    host.addOps("draft_channel_changes", [SYNC]);
    const pending = host.submit({ ownerTainted: false });
    host.addOps("draft_channel_changes", [EDIT]);
    expect(await host.submit({ ownerTainted: false })).toEqual({ errors: ["A submit is already in progress for this turn."] });
    release();
    const result = await pending;
    expect("approvalId" in result && result.lines).toEqual(["do channel.sync #1", "Warning: grants **Administrator**"]);
    expect(host.dropUnsubmitted()).toBe(1);
  });

  test("a thrown prepare is reported as an error", async () => {
    const { host } = setup({ prepare: async () => Promise.reject(new Error("boom")) });
    host.addOps("draft_channel_changes", [SYNC]);
    expect(await host.submit({ ownerTainted: false })).toEqual({ errors: ["Could not prepare the changes: boom"] });
    expect(host.discardDraft()).toBe(1);
  });
});

describe("DiscordServerActionsHost draft", () => {
  test("dropUnsubmitted discards and returns the count", () => {
    const { host } = setup();
    expect(host.dropUnsubmitted()).toBe(0);
    host.addOps("draft_channel_changes", [SYNC, EDIT]);
    expect(host.dropUnsubmitted()).toBe(2);
    expect(host.discardDraft()).toBe(0);
  });

  test("addOps uses the cached parent category for sync conflicts", () => {
    const { host } = setup({ channels: { "3000": { parentId: "2000" } } });
    host.addOps("draft_permission_changes", [{ kind: "channel.lock", channel: "2000" }]);
    const r = host.addOps("draft_channel_changes", [SYNC]);
    expect("error" in r && r.error).toContain("copies category 2000's overwrites");
  });

  test("addOps rejects ops for the wrong tool", () => {
    const { host } = setup();
    const r = host.addOps("draft_role_changes", [SYNC]);
    expect("error" in r && r.error).toContain('"channel.sync" belongs to draft_channel_changes');
  });
});

describe("DiscordServerActionsHost.listPending", () => {
  function stored(id: string, guildId: string, expiresAt: number): StoredApproval {
    return {
      id,
      guildId,
      threadId: "t",
      messageId: "m",
      requesterId: "user-2",
      requesterTainted: false,
      batch: batchFor([SYNC]),
      status: "pending",
      results: null,
      decidedBy: null,
      createdAt: NOW - 1000,
      expiresAt,
      decidedAt: null,
    };
  }

  test("lists this guild's unexpired pending approvals with their summaries", async () => {
    insertApproval(stored("aaaaaaaaaa", GUILD, NOW + 1000), orm);
    insertApproval(stored("bbbbbbbbbb", GUILD, NOW - 1), orm);
    insertApproval(stored("cccccccccc", "other", NOW + 1000), orm);
    const { host } = setup();
    expect(await host.listPending()).toEqual([{ id: "aaaaaaaaaa", requesterId: "user-2", lines: ["do channel.sync #1"], expiresAt: NOW + 1000 }]);
  });
});

describe("sidebarOrder", () => {
  const ch = (id: string, type: ChannelType, rawPosition: number, parentId: string | null = null) => ({ id, type, rawPosition, parentId });

  test("uncategorised first, then categories with text before voice, empty categories included", () => {
    const order = sidebarOrder([
      ch("10", ChannelType.GuildCategory, 1),
      ch("11", ChannelType.GuildCategory, 0),
      ch("12", ChannelType.GuildCategory, 2),
      ch("20", ChannelType.GuildVoice, 0, "10"),
      ch("21", ChannelType.GuildText, 5, "10"),
      ch("22", ChannelType.GuildForum, 1, "10"),
      ch("23", ChannelType.GuildText, 0, "11"),
      ch("30", ChannelType.GuildText, 3),
      ch("31", ChannelType.GuildStageVoice, 0),
      ch("32", ChannelType.GuildText, 3),
    ]).map((c) => c.id);
    expect(order).toEqual(["30", "32", "31", "11", "23", "10", "22", "21", "20", "12"]);
  });
});
