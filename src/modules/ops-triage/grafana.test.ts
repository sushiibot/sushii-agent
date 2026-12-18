import { afterEach, beforeEach, expect, test } from "bun:test";
import { config } from "../../config.ts";
import { getTraceById, queryLoki, queryTempo } from "./grafana.ts";

const originalFetch = globalThis.fetch;
const originalUrl = config.grafanaBaseUrl;
const range = { startMs: 1000, endMs: 2200 };
const traceId = "abcde12345678900abcde12345678900";
let calls: URL[];
let reply: () => Response;
let signal: AbortSignal | undefined;

beforeEach(() => {
  calls = [];
  config.grafanaBaseUrl = "https://grafana.invalid";
  reply = () => Response.json({ data: { result: [] }, traces: [] });
  globalThis.fetch = (async (url: URL, options: RequestInit) => {
    calls.push(url);
    signal = options.signal ?? undefined;
    return reply();
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  config.grafanaBaseUrl = originalUrl;
});

test("repo selectors use deployed Loki labels and only traced Tempo services", async () => {
  const mappings = [
    ["sushii-agent", "sushii_agent", "sushii-agent"],
    ["sushii-bot", "sushii-bot", "sushii-bot"],
    ["sushii-sns", "sushii_sns", "sushii-sns"],
    ["sushii-modmail", "sushii_modmail_prod", "sushii-modmail-prod"],
    ["sushii-mcp", "sushii_mcp"],
    ["sushii-leveling-bot", "sushii_leveling_lisa"],
  ];
  for (const [service, label, tempo] of mappings) {
    await queryLoki({ ...range, service });
    expect(calls.at(-1)?.searchParams.get("query")).toBe(`{service_name="${label}"}`);
    const before = calls.length;
    await queryTempo(service, 1000, 2200);
    if (tempo) expect(calls.at(-1)?.searchParams.get("q")).toBe(`{resource.service.name="${tempo}"}`);
    else expect(calls.length).toBe(before);
  }
  await queryLoki(range);
  expect(calls.at(-1)?.searchParams.get("query")).toBe('{service_name=~".+"}');
  await queryTempo("sushii_modmail_prod", 1000, 2200);
  expect(calls.at(-1)?.searchParams.get("q")).toBe('{resource.service.name="sushii-modmail-prod"}');
});

test("escaped selectors preserve literal values while raw LogQL still supports aggregations", async () => {
  const service = 'a"} |= "b';
  const query = 'foo"bar';
  await queryLoki({ ...range, service, query });
  expect(calls[0].searchParams.get("query")).toBe(`{service_name=${JSON.stringify(service)}} |= ${JSON.stringify(query)}`);
  const logql = 'count_over_time({service_name="sushii-bot"}[1m])';
  reply = () => Response.json({ data: { resultType: "matrix", result: [{ metric: {}, values: [[1, "13"]] }] } });
  expect(await queryLoki({ ...range, logql })).toContain("{} = 13");
  expect(calls[1].searchParams.get("query")).toBe(logql);
});

test("newest logs are retained and chronologically ordered with service and scrubbed output", async () => {
  const values = Array.from({ length: 101 }, (_, n) => [String(n + 1), `entry-${n}!`]);
  reply = () => Response.json({ data: { result: [
    { stream: { service_name: "agent" }, values },
    { stream: { service_name: "bot" }, values: [["102", "authorization: bearer abcdefgh12345"]] },
  ] } });
  const result = await queryLoki(range);
  expect(result).not.toContain("entry-0!");
  expect(result).toContain("[agent] entry-100!");
  expect(result).toContain("[bot] authorization: bearer REDACTED");
  expect(result).not.toContain("abcdefgh12345");
  expect(result.indexOf("entry-99!")).toBeLessThan(result.indexOf("entry-100!"));
});

test("invalid trace IDs and inverted time ranges never reach the datasource proxy", async () => {
  for (const id of ["../search", "abc", "0".repeat(32), traceId + "?query=1", traceId + "/../other"]) {
    await expect(getTraceById(id)).rejects.toThrow("trace ID");
  }
  await expect(queryLoki({ startMs: 10, endMs: 0 })).rejects.toThrow("start time");
  expect(calls).toEqual([]);
});

test("Tempo batches and OTLP resourceSpans show services, children and errors", async () => {
  const parent = { name: "outer", spanId: "a", startTimeUnixNano: "0", endTimeUnixNano: "3000000" };
  const child = { ...parent, name: "inner", spanId: "b", parentSpanId: "a", status: { code: "STATUS_CODE_ERROR" } };
  for (const key of ["resourceSpans", "batches"]) {
    reply = () => Response.json({ [key]: [{
      resource: { attributes: [{ key: "service.name", value: { stringValue: "service" } }] },
      scopeSpans: [{ spans: [child, parent] }],
    }] });
    expect(await getTraceById(traceId)).toBe("[service] outer (3ms)\n  [service] inner (3ms) [ERROR]");
  }
});

test("each request has a deadline signal, honors cancellation and suppresses raw errors", async () => {
  const controller = new AbortController();
  await queryLoki(range, controller.signal);
  expect(signal).toBeInstanceOf(AbortSignal);
  controller.abort();
  expect(signal?.aborted).toBe(true);
  reply = () => new Response("private proxy metadata", { status: 503 });
  await expect(queryTempo("sushii-agent", 1000, 2200)).rejects.toThrow(/^Tempo search failed \(HTTP 503\)\.$/);
  reply = () => new Response("private proxy metadata", { status: 404 });
  expect(await getTraceById(traceId)).toContain("No trace found");
});

test("limits data before parsing and bounds output to the model", async () => {
  reply = () => new Response("x".repeat(8 * 1024 * 1024 + 1));
  await expect(queryLoki(range)).rejects.toThrow("response too large");
  reply = () => Response.json({ data: { result: [{ stream: {}, values: [["1", "x".repeat(50000)]] }] } });
  const result = await queryLoki(range);
  expect(result.length).toBeLessThanOrEqual(24_000);
  expect(result).toContain("truncated");
});

test("sensitive trace attributes stay out of model input while usage counts remain", async () => {
  reply = () => Response.json({ batches: [{ scopeSpans: [{ spans: [{
    spanId: "a", name: "chat", startTimeUnixNano: "0", endTimeUnixNano: "1",
    attributes: [
      { key: "gen_ai.input.messages", value: { stringValue: "private prompt" } },
      { key: "http.request.header.authorization", value: { stringValue: "private auth" } },
      { key: "gen_ai.usage.input_tokens", value: { intValue: "42" } },
    ],
  }] }] }] });
  const result = await getTraceById(traceId);
  expect(result).not.toContain("private");
  expect(result).toContain("gen_ai.usage.input_tokens=42");
});
