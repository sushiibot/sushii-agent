import type { Guild, GuildMember } from "discord.js";
import { isRef, REF_ENTITY_BY_KIND, REF_PREFIX } from "../../../core/tools/serverActions/ops.ts";
import { HANDLERS, handlerFor } from "./handlers/index.ts";
import { DriftError, PartialError, SkippedError, type ApplyContext, type OpHandler, type OpResult, type PreparedBatch } from "./types.ts";

const MAX_ERROR_CHARS = 300;

// Length floor keeps prose like "the bot is missing…" intact.
const TOKEN_PATTERN = /\b(Bot|Bearer)\s+[A-Za-z0-9._~+/=-]{20,}/gi;

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]!.trim();
}

function describeError(err: unknown): string {
  if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "number") {
    const { code, message } = err as { code: number; message?: unknown };
    const msg = typeof message === "string" ? firstLine(message) : "";
    return `${msg || "Discord API error"} (${code})`;
  }
  if (err instanceof Error) return (typeof err.message === "string" ? firstLine(err.message) : "") || (typeof err.name === "string" ? firstLine(err.name) : "");
  return firstLine(String(err));
}

export function shortError(err: unknown): string {
  let text: string;
  try {
    text = describeError(err).replace(TOKEN_PATTERN, "$1 [redacted]");
  } catch {
    text = "";
  }
  text ||= "unknown error";
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text;
}

export async function applyBatch(guild: Guild, batch: PreparedBatch, reason: string, handlers: readonly OpHandler[] = HANDLERS): Promise<OpResult[]> {
  let me: GuildMember;
  try {
    me = await guild.members.fetchMe({ force: true });
  } catch (err) {
    const error = `could not load the bot's member: ${shortError(err)}`;
    return batch.ops.map((p) => ({ index: p.index, status: "failed", error }));
  }

  const declaredBy = new Map<string, number>();
  for (const p of batch.ops) {
    const name = (p.op as { ref?: string }).ref;
    if (REF_ENTITY_BY_KIND[p.op.kind] && typeof name === "string") declaredBy.set(name, p.index);
  }

  const results = new Map<number, OpResult>();
  const out: OpResult[] = [];

  const resolve = (ref: string): string => {
    if (!isRef(ref)) return ref;
    const at = declaredBy.get(ref.slice(REF_PREFIX.length));
    if (at === undefined) throw new Error(`${ref} is not declared in this batch`);
    const res = results.get(at);
    if (!res || res.status !== "applied") throw new SkippedError(at);
    if (!res.createdId) throw new Error(`op ${at + 1} did not report the id it created`);
    return res.createdId;
  };

  for (const prepared of batch.ops) {
    let result: OpResult;
    const unmet = prepared.dependsOn.find((d) => results.get(d)?.status !== "applied");
    if (unmet !== undefined) {
      result = { index: prepared.index, status: "skipped", dependsOn: unmet };
    } else {
      const handler = handlerFor(prepared.op.kind, handlers);
      try {
        if (!handler) throw new Error(`no handler for ${prepared.op.kind}`);
        const ctx: ApplyContext = { guild, me, resolve, reason };
        const outcome = await handler.apply(ctx, prepared);
        result = { index: prepared.index, status: "applied" };
        if (outcome?.createdId) result.createdId = outcome.createdId;
        if (outcome?.note) result.note = outcome.note;
      } catch (err) {
        if (err instanceof SkippedError) result = { index: prepared.index, status: "skipped", dependsOn: err.dependsOnIndex };
        else if (err instanceof DriftError) result = { index: prepared.index, status: "drifted", error: shortError(err) };
        else if (err instanceof PartialError) {
          result = { index: prepared.index, status: "partial", error: shortError(err) };
          if (err.createdId) result.createdId = err.createdId;
        }
        else result = { index: prepared.index, status: "failed", error: shortError(err) };
      }
    }
    results.set(prepared.index, result);
    out.push(result);
  }
  return out;
}
