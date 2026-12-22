// Owner-only observability/triage tools. Grafana/Loki/Tempo are plain HTTP — no
// discord.js, no host needed. Owner-gating is a RUNTIME check against the principal registry (any
// linked identity of the owner, on any surface).
import type { ToolEntry, ToolContext } from "../../contracts.ts";
import { resolvePrincipal } from "../../../orchestration/principals.ts";
import { queryLoki, queryTempo, getTraceById } from "../../../modules/ops-triage/grafana.ts";

/** Denial string, or undefined when the caller resolves (on THIS surface) to the owner principal. */
function requireOwner(ctx: ToolContext): string | undefined {
  const resolved = ctx.owner?.userId ? resolvePrincipal(ctx.space.surface, ctx.owner.userId) : undefined;
  return resolved?.isOwner ? undefined : "This tool is owner-only.";
}

export const searchLogsEntry: ToolEntry = {
  name: "search_logs",
  definition: {
    name: "search_logs",
    description: "Search service logs (and traces) in Grafana/Loki/Tempo over an explicit time range. Owner-only.",
    parameters: {
      type: "object",
      properties: {
        since: { type: "string", description: "Start of the time range, ISO 8601." },
        until: { type: "string", description: "End of the time range, ISO 8601." },
        service: { type: "string", description: "Which bot/service to search. Omit to search all. Also selects the Tempo trace query." },
        query: { type: "string", description: "Free-text substring to filter log lines on. Ignored when `logql` is given." },
        logql: { type: "string", description: "Raw LogQL (stream label: service_name) used verbatim, bypassing the service/query selector — for chained filters (`|= A |= B`), `!=`, `| json`, or rate/aggregation. `service` still drives the trace query." },
        include_traces: { type: "boolean", description: "Whether to also query Tempo for traces. Default true." },
      },
      required: ["since", "until"],
    },
  },
  requiresHosts: [],
  async execute(input, ctx) {
    const denied = requireOwner(ctx);
    if (denied) return { content: denied };

    const since = input.since as string;
    const until = input.until as string;
    const service = input.service as string | undefined;
    const query = input.query as string | undefined;
    const logql = input.logql as string | undefined;
    const includeTraces = input.include_traces !== false;
    const startMs = Date.parse(since);
    const endMs = Date.parse(until);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) return { content: "since/until must be valid ISO 8601 timestamps." };

    const logs = await queryLoki({ service, query, logql, startMs, endMs }, ctx.abortSignal);
    const parts = [`Logs ${since} to ${until}${service ? ` (${service})` : ""}:`, logs];
    if (includeTraces) {
      try {
        const traces = await queryTempo(service, startMs, endMs, ctx.abortSignal);
        if (traces) parts.push("", "Traces:", traces);
      } catch (err) {
        parts.push("", `(trace lookup failed: ${err instanceof Error ? err.message : String(err)})`);
      }
    }
    return { content: parts.join("\n") };
  },
};

export const getTraceEntry: ToolEntry = {
  name: "get_trace",
  definition: {
    name: "get_trace",
    description: "Fetch the full span tree for one trace by ID. Owner-only.",
    parameters: {
      type: "object",
      properties: { trace_id: { type: "string", description: "The Tempo trace ID." } },
      required: ["trace_id"],
    },
  },
  requiresHosts: [],
  async execute(input, ctx) {
    const denied = requireOwner(ctx);
    if (denied) return { content: denied };
    const traceId = input.trace_id as string;
    const spans = await getTraceById(traceId, ctx.abortSignal);
    return { content: `Trace ${traceId}:\n${spans}` };
  },
};

export const OPS_TRIAGE_TOOL_ENTRIES: ToolEntry[] = [searchLogsEntry, getTraceEntry];
