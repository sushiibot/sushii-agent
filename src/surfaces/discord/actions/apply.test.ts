import { describe, expect, test } from "bun:test";
import type { Guild } from "discord.js";
import type { Op, OpKind } from "../../../core/tools/serverActions/ops.ts";
import { applyBatch, shortError } from "./apply.ts";
import { DriftError, PartialError, type ApplyContext, type ApplyOutcome, type OpHandler, type PreparedBatch, type PreparedOp } from "./types.ts";

function makeGuild(fetchMeFails = false): { guild: Guild; fetches: unknown[] } {
  const fetches: unknown[] = [];
  const guild = {
    id: "100",
    members: {
      fetchMe: async (opts: unknown) => {
        fetches.push(opts);
        if (fetchMeFails) throw new Error("Missing Access");
        return { id: "bot" };
      },
    },
  };
  return { guild: guild as unknown as Guild, fetches };
}

function prepared(index: number, op: Op, dependsOn: number[] = []): PreparedOp {
  return { index, op, summary: op.kind, detail: [], required: [], toggled: [], warnings: [], dependsOn, snapshot: null };
}

function batchOf(ops: PreparedOp[]): PreparedBatch {
  return { ops, required: [], warnings: [], preparedAt: 0 };
}

const KINDS: OpKind[] = ["channel.create", "channel.edit", "channel.sync", "role.create", "channel.lock", "overwrite.set"];

function handler(fn: (ctx: ApplyContext, p: PreparedOp) => Promise<ApplyOutcome>): OpHandler {
  return { kinds: KINDS, prepare: async () => ({ error: "unused" }), apply: fn };
}

describe("applyBatch", () => {
  test("runs ops in order, resolves refs to created ids and passes the reason", async () => {
    const calls: string[] = [];
    const h = handler(async (ctx, p) => {
      calls.push(`${p.index}:${ctx.reason}`);
      if (p.op.kind === "role.create") return { createdId: "r1" };
      if (p.op.kind === "channel.lock") return { note: `allowed ${ctx.resolve(p.op.allowRoles![0]!)} in ${ctx.resolve(p.op.channel)}` };
      return {};
    });
    const { guild, fetches } = makeGuild();
    const results = await applyBatch(guild, batchOf([
      prepared(0, { kind: "role.create", ref: "staff", name: "Staff" }),
      prepared(1, { kind: "channel.lock", channel: "7", allowRoles: ["$ref:staff"] }, [0]),
    ]), "why", [h]);
    expect(fetches).toEqual([{ force: true }]);
    expect(calls).toEqual(["0:why", "1:why"]);
    expect(results).toEqual([
      { index: 0, status: "applied", createdId: "r1" },
      { index: 1, status: "applied", note: "allowed r1 in 7" },
    ]);
  });

  test("skips dependents of a failed op, transitively, without calling them", async () => {
    const called: number[] = [];
    const h = handler(async (_ctx, p) => {
      called.push(p.index);
      if (p.index === 0) throw Object.assign(new Error("Missing Permissions"), { code: 50013 });
      return { createdId: `id${p.index}` };
    });
    const results = await applyBatch(makeGuild().guild, batchOf([
      prepared(0, { kind: "channel.create", ref: "cat", name: "c", type: "category" }),
      prepared(1, { kind: "channel.create", ref: "a", name: "a", type: "text", parent: "$ref:cat" }, [0]),
      prepared(2, { kind: "channel.sync", channel: "$ref:a" }, [1]),
      prepared(3, { kind: "channel.edit", channel: "9", name: "z" }),
    ]), "r", [h]);
    expect(called).toEqual([0, 3]);
    expect(results).toEqual([
      { index: 0, status: "failed", error: "Missing Permissions (50013)" },
      { index: 1, status: "skipped", dependsOn: 0 },
      { index: 2, status: "skipped", dependsOn: 1 },
      { index: 3, status: "applied", createdId: "id3" },
    ]);
  });

  test("a SkippedError from resolve becomes skipped", async () => {
    const h = handler(async (ctx, p) => {
      if (p.index === 0) throw new DriftError("changed");
      ctx.resolve("$ref:staff");
      return {};
    });
    // dependsOn deliberately left empty so the handler's own resolve() call is what skips it.
    const results = await applyBatch(makeGuild().guild, batchOf([
      prepared(0, { kind: "role.create", ref: "staff", name: "Staff" }),
      prepared(1, { kind: "overwrite.set", channel: "7", target: { type: "role", id: "$ref:staff" }, flags: {} }),
    ]), "r", [h]);
    expect(results).toEqual([
      { index: 0, status: "drifted", error: "changed" },
      { index: 1, status: "skipped", dependsOn: 0 },
    ]);
  });

  test("isolates failures: one result per op, never throws, short errors", async () => {
    const h = handler(async (_ctx, p) => {
      if (p.index === 1) throw new Error(`line one\n    at stack frame\n${"x".repeat(1000)}`);
      if (p.index === 2) throw "plain string";
      return {};
    });
    const results = await applyBatch(makeGuild().guild, batchOf([
      prepared(0, { kind: "channel.edit", channel: "1", name: "a" }),
      prepared(1, { kind: "channel.edit", channel: "2", name: "b" }),
      prepared(2, { kind: "channel.edit", channel: "3", name: "c" }),
      prepared(3, { kind: "role.edit", role: "4", name: "d" }),
      prepared(4, { kind: "channel.edit", channel: "5", name: "e" }),
    ]), "r", [h]);
    expect(results.map((r) => r.status)).toEqual(["applied", "failed", "failed", "failed", "applied"]);
    expect(results.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(results[1]).toEqual({ index: 1, status: "failed", error: "line one" });
    expect(results[2]).toEqual({ index: 2, status: "failed", error: "plain string" });
    expect(results[3]).toEqual({ index: 3, status: "failed", error: "no handler for role.edit" });
  });

  test("a PartialError becomes partial with its created id, and dependents are skipped", async () => {
    const h = handler(async (_ctx, p) => {
      if (p.index === 0) throw new PartialError("created <@&9> but couldn't place it", "9");
      return {};
    });
    const results = await applyBatch(makeGuild().guild, batchOf([
      prepared(0, { kind: "role.create", ref: "r", name: "R", above: "5" }),
      prepared(1, { kind: "channel.lock", channel: "7", allowRoles: ["$ref:r"] }, [0]),
    ]), "r", [h]);
    expect(results).toEqual([
      { index: 0, status: "partial", error: "created <@&9> but couldn't place it", createdId: "9" },
      { index: 1, status: "skipped", dependsOn: 0 },
    ]);
  });

  test("a failed bot member fetch fails every op", async () => {
    const results = await applyBatch(makeGuild(true).guild, batchOf([
      prepared(0, { kind: "channel.edit", channel: "1", name: "a" }),
      prepared(1, { kind: "channel.edit", channel: "2", name: "b" }),
    ]), "r", [handler(async () => ({}))]);
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.status === "failed" && r.error.includes("Missing Access"))).toBe(true);
  });
});

describe("shortError", () => {
  test("keeps the API code when the message is multi-line", () => {
    const err = Object.assign(new Error("Invalid Form Body\nname[BASE_TYPE_REQUIRED]: required"), { code: 50035 });
    expect(shortError(err)).toBe("Invalid Form Body (50035)");
  });

  test("never throws while formatting", () => {
    const hostile = { toString() { throw new Error("nope"); } };
    expect(shortError(hostile)).toBe("unknown error");
    expect(shortError(Object.create(null))).toBe("unknown error");
    expect(shortError(Object.assign(new Error(""), { name: null }))).toBe("unknown error");
  });

  test("redacts tokens", () => {
    expect(shortError(new Error("request with Authorization: Bot MTk4NjIyNDgzNDcx.GaBcDe.abcdefghijklmnop_qrstuv-wx failed"))).toBe("request with Authorization: Bot [redacted] failed");
    expect(shortError(new Error("bearer eyJhbGci.payload.sig"))).toBe("bearer [redacted]");
    expect(shortError(new Error("The bot is missing Manage Roles"))).toBe("The bot is missing Manage Roles");
  });
});
