import { scrubSecrets } from "../../logger.ts";
import { config } from "../../config.ts";
import { secrets } from "../../secrets.ts";

/** Loki and Tempo aren't reachable from the deploy host, so queries go through Grafana's datasource proxy. */
function datasourceProxyUrl(datasourceUid: string, path: string): URL {
  if (!config.grafanaBaseUrl) throw new Error("GRAFANA_BASE_URL is not configured.");
  return new URL(`/api/datasources/proxy/uid/${datasourceUid}${path}`, config.grafanaBaseUrl);
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 24_000;
const TRACE_ID = /^(?:[a-f0-9]{16}|[a-f0-9]{32})$/i;

function toolOutput(value: string): string {
  const text = scrubSecrets(value);
  const suffix = "\n[Output truncated. Narrow the query.]";
  return text.length <= MAX_OUTPUT_CHARS ? text : text.slice(0, MAX_OUTPUT_CHARS - suffix.length) + suffix;
}

// Limit both decoded bytes (before parsing) and time spent streaming. Never return raw proxy
// error pages to the model: they can contain request metadata and credentials.
async function grafanaJson<T>(url: URL, operation: string, signal?: AbortSignal): Promise<T | undefined> {
  const deadline = AbortSignal.timeout(15_000);
  const res = await fetch(url, {
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    redirect: "error",
    headers: {
      Accept: "application/json",
      ...(secrets.GRAFANA_API_TOKEN ? { Authorization: `Bearer ${secrets.GRAFANA_API_TOKEN}` } : {}),
    },
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 404 && operation === "Tempo trace lookup") return undefined;
    throw new Error(`${operation} failed (HTTP ${res.status}).`);
  }
  if (!res.body) throw new Error(`${operation} returned no data.`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error(`${operation} response too large. Narrow the query.`);
    }
    text += decoder.decode(value, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode()) as T;
  } catch {
    throw new Error(`${operation} returned invalid JSON.`);
  }
}

// Repo names, Loki service_name labels and OpenTelemetry resource names differ.
const SERVICES = [
  { repo: "sushii-bot", loki: "sushii-bot", tempo: "sushii-bot" },
  { repo: "sushii-agent", loki: "sushii_agent", tempo: "sushii-agent" },
  { repo: "sushii-sns", loki: "sushii_sns", tempo: "sushii-sns" },
  { repo: "sushii-leveling-bot", loki: "sushii_leveling_lisa" },
  { repo: "sushii-modmail", loki: "sushii_modmail_prod", tempo: "sushii-modmail-prod" },
  { repo: "sushii-mcp", loki: "sushii_mcp" },
];

function serviceFor(name: string) {
  return SERVICES.find((s) => s.repo === name || s.loki === name || s.tempo === name);
}

function checkRange(start: number, end: number): void {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) {
    throw new Error("Expected a valid start time before the end time.");
  }
}

interface LokiStreamEntry {
  stream: Record<string, string>;
  values: [string, string][];
}
interface LokiMatrixEntry {
  metric: Record<string, string>;
  values: [number, string][];
}
interface LokiVectorEntry {
  metric: Record<string, string>;
  value: [number, string];
}
interface LokiQueryResult {
  data: {
    resultType?: "streams" | "matrix" | "vector" | string;
    result: (LokiStreamEntry | LokiMatrixEntry | LokiVectorEntry)[];
  };
}

export interface LogSearchParams {
  service?: string;
  /** Free-text substring filter, applied as a LogQL line filter (case-sensitive). Ignored when `logql` is set. */
  query?: string;
  /** Raw LogQL used VERBATIM as the query, bypassing the service_name selector — the model's escape
   *  hatch for chained filters (`|= A |= B`), `!=`, `| json`, and rate/aggregation expressions. */
  logql?: string;
  startMs: number;
  endMs: number;
}

function labelSet(metric: Record<string, string>): string {
  const entries = Object.entries(metric);
  if (entries.length === 0) return "{}";
  return `{${entries.map(([k, v]) => `${k}="${v}"`).join(", ")}}`;
}

/** Queries Loki (via Grafana's datasource-proxy) over an explicit [startMs, endMs) range. Formats
 *  log-stream results as timestamped lines; matrix/vector results (from an aggregating `logql`) as
 *  a label-set plus its value(s), rather than mis-formatting numbers as log lines. */
export async function queryLoki({ service, query, logql, startMs, endMs }: LogSearchParams, signal?: AbortSignal): Promise<string> {
  checkRange(startMs, endMs);
  const label = service ? (serviceFor(service)?.loki ?? service) : undefined;
  let selector: string;
  if (logql) {
    selector = logql;
  } else {
    const streamSelector = label ? `{service_name=${JSON.stringify(label)}}` : `{service_name=~".+"}`;
    selector = query ? `${streamSelector} |= ${JSON.stringify(query)}` : streamSelector;
  }
  const startNs = BigInt(startMs) * 1_000_000n;
  const endNs = BigInt(endMs) * 1_000_000n;

  const url = datasourceProxyUrl("loki", "/loki/api/v1/query_range");
  url.searchParams.set("query", selector);
  url.searchParams.set("start", startNs.toString());
  url.searchParams.set("end", endNs.toString());
  url.searchParams.set("limit", "200");

  const body = await grafanaJson<LokiQueryResult>(url, "Loki query", signal);
  if (!Array.isArray(body?.data?.result)) throw new Error("Loki returned an invalid query result.");
  const scope = logql ? `\`${logql}\`` : (label ?? "any service");
  const window = `between ${new Date(startMs).toISOString()} and ${new Date(endMs).toISOString()}`;

  // An aggregating query (rate/count_over_time/sum by …) returns matrix/vector, where each entry is
  // a metric label-set + numeric sample(s) — NOT a log stream. Format it as such.
  if (body.data.resultType === "matrix" || body.data.resultType === "vector") {
    const rows: string[] = [];
    for (const e of body.data.result as (LokiMatrixEntry | LokiVectorEntry)[]) {
      const labels = labelSet(e.metric);
      if ("value" in e) rows.push(`${labels} = ${e.value[1]}`);
      else {
        for (const [ts, v] of e.values) {
          rows.push(`[${new Date(ts * 1000).toISOString()}] ${labels} = ${v}`);
          if (rows.length > 100) break;
        }
      }
      if (rows.length > 100) break;
    }
    if (rows.length > 100) rows[100] = "[More samples omitted. Narrow the query.]";
    return toolOutput(rows.length ? rows.join("\n") : `No results for ${scope} ${window}.`);
  }

  // Loki defaults to newest first across streams. Keep the most recent hundred and display
  // them in time order, preserving service attribution even in multi-service searches.
  const streams = body.data.result as LokiStreamEntry[];
  const entries = streams.flatMap((s) => s.values.map(([ts, line]) => ({
    ts: BigInt(ts), line, service: s.stream.service_name,
  })));
  entries.sort((a, b) => Number(a.ts - b.ts));
  if (!entries.length) return toolOutput(`No log lines found for ${scope} ${window}${!logql && query ? ` matching "${query}"` : ""}.`);
  const lines = entries.slice(-100).map((e) =>
    `[${new Date(Number(e.ts / 1_000_000n)).toISOString()}]${e.service ? ` [${e.service}]` : ""} ${e.line}`,
  );
  if (entries.length > 100) lines.unshift("[Earlier log lines omitted. Narrow the query.]");
  return toolOutput(lines.join("\n"));
}

interface TempoSearchResult {
  traces?: {
    traceID: string;
    rootServiceName?: string;
    rootTraceName?: string;
    startTimeUnixNano?: string;
    durationMs?: number;
  }[];
}

/** Searches Tempo (via Grafana's datasource-proxy) via TraceQL for traces from `service` over an explicit [startMs, endMs) range. */
export async function queryTempo(service: string | undefined, startMs: number, endMs: number, signal?: AbortSignal): Promise<string | undefined> {
  checkRange(startMs, endMs);
  const serviceName = service ? serviceFor(service)?.tempo : undefined;
  if (service && !serviceName) return undefined; // no tracing for this service — don't bother querying

  const traceql = serviceName ? `{resource.service.name="${serviceName}"}` : `{}`;
  const startSec = Math.floor(startMs / 1000);
  const endSec = Math.ceil(endMs / 1000);

  const url = datasourceProxyUrl("tempo", "/api/search");
  url.searchParams.set("q", traceql);
  url.searchParams.set("start", startSec.toString());
  url.searchParams.set("end", endSec.toString());
  url.searchParams.set("limit", "20");

  const body = await grafanaJson<TempoSearchResult>(url, "Tempo search", signal);
  const traces = body?.traces ?? [];
  if (traces.length === 0) return `No traces found for ${serviceName ?? "any service"} between ${new Date(startMs).toISOString()} and ${new Date(endMs).toISOString()}.`;

  return toolOutput(traces.slice(0, 20)
    .map((t) => {
      const start = t.startTimeUnixNano ? new Date(Number(BigInt(t.startTimeUnixNano) / 1_000_000n)).toISOString() : "?";
      return `trace:${t.traceID} [${start}] ${t.rootServiceName ?? "?"} ${t.rootTraceName ?? ""} (${t.durationMs ?? "?"}ms)`;
    })
    .join("\n"));
}

interface OtlpAttributeValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: OtlpAttributeValue[] };
}

interface OtlpAttribute {
  key: string;
  value?: OtlpAttributeValue;
}

interface OtlpEvent {
  name: string;
  timeUnixNano?: string;
  attributes?: OtlpAttribute[];
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: OtlpAttribute[];
  status?: { code?: number | string; message?: string };
  events?: OtlpEvent[];
}

interface ResourceSpans {
  resource?: { attributes?: OtlpAttribute[] };
  scopeSpans?: { spans?: OtlpSpan[] }[];
  instrumentationLibrarySpans?: { spans?: OtlpSpan[] }[];
}

interface OtlpTrace {
  resourceSpans?: ResourceSpans[];
  batches?: ResourceSpans[];
}

function formatAttrValue(v: OtlpAttributeValue | undefined): string {
  if (!v) return "";
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return v.intValue;
  if (v.doubleValue !== undefined) return String(v.doubleValue);
  if (v.boolValue !== undefined) return String(v.boolValue);
  if (v.arrayValue) return `[${(v.arrayValue.values ?? []).map(formatAttrValue).join(", ")}]`;
  return "";
}

// Other services may still emit raw headers, prompts or tool payloads. Keep names and
// numeric usage attributes available without sending message bodies to a second model.
const PRIVATE_ATTRIBUTE = /(?:^|[._-])(?:authorization|cookie|password|secret|token|api[_-]?key)$|^gen_ai\.(?:input\.messages|output\.messages|system_instructions|prompt|completion|tool\.call\.(?:arguments|result))(?:\.|$)/i;

function formatAttrs(attrs: OtlpAttribute[] | undefined): string {
  if (!attrs?.length) return "";
  return attrs.map((a) => `${a.key}=${PRIVATE_ATTRIBUTE.test(a.key) ? "[REDACTED]" : formatAttrValue(a.value)}`).join(" ");
}

// OTel status codes: 0 = unset, 1 = ok, 2 = error.
const STATUS_ERROR = 2;

/**
 * Fetches a single trace by ID (via Grafana's datasource-proxy) and flattens its span tree into
 * plain text — depth-indented, ordered depth-first by start time, with duration/attributes/error
 * status/events per span.
 */
export async function getTraceById(traceId: string, signal?: AbortSignal): Promise<string> {
  if (!TRACE_ID.test(traceId) || /^0+$/.test(traceId)) throw new Error("Expected a nonzero 16- or 32-digit hexadecimal trace ID.");
  const url = datasourceProxyUrl("tempo", `/api/traces/${traceId}`);
  const body = await grafanaJson<OtlpTrace>(url, "Tempo trace lookup", signal);
  const spans = (body?.resourceSpans ?? body?.batches ?? []).flatMap((rs) => {
    const service = rs.resource?.attributes?.find((a) => a.key === "service.name")?.value?.stringValue;
    return (rs.scopeSpans ?? rs.instrumentationLibrarySpans ?? [])
      .flatMap((ss) => (ss.spans ?? []).map((span) => ({ span, service })));
  });
  if (spans.length === 0) return `No trace found with ID ${traceId}.`;

  const spanIds = new Set(spans.map((e) => e.span.spanId));
  const byParent = new Map<string, typeof spans>();
  for (const entry of spans) {
    const parent = entry.span.parentSpanId;
    const key = parent && spanIds.has(parent) ? parent : "";
    const siblings = byParent.get(key) ?? [];
    siblings.push(entry);
    byParent.set(key, siblings);
  }

  // Bound deep or malformed traces independently of the HTTP payload size.
  let output = "";
  const seen = new Set<string>();
  function render(parentId: string, depth: number): void {
    const children = (byParent.get(parentId) ?? []).sort((a, b) => Number(BigInt(a.span.startTimeUnixNano) - BigInt(b.span.startTimeUnixNano)));
    for (const { span, service } of children) {
      if (output.length >= MAX_OUTPUT_CHARS) return;
      if (seen.has(span.spanId)) continue;
      seen.add(span.spanId);
      const durationMs = Number((BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1_000_000n);
      const indent = "  ".repeat(depth);
      const statusFlag = span.status?.code === STATUS_ERROR || span.status?.code === "STATUS_CODE_ERROR" ? " [ERROR]" : "";
      const statusMsg = span.status?.message ? ` "${span.status.message}"` : "";
      output += `${indent}${service ? `[${service}] ` : ""}${span.name} (${durationMs}ms)${statusFlag}${statusMsg}\n`;
      const attrs = formatAttrs(span.attributes);
      if (attrs) output += `${indent}  ${attrs}\n`;
      for (const event of span.events ?? []) {
        if (output.length >= MAX_OUTPUT_CHARS) break;
        output += `${indent}  event: ${event.name} ${formatAttrs(event.attributes)}`.trimEnd() + "\n";
      }
      if (depth < 64) render(span.spanId, depth + 1);
    }
  }
  render("", 0);
  if (seen.size < spans.length) output += "[Some spans omitted due to size, depth or invalid parent links.]";
  return toolOutput(output.trimEnd());
}
