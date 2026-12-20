import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { type Span, SpanStatusCode } from "@opentelemetry/api";
import { tracer } from "../../telemetry.ts";
import { getLogger } from "../../logger.ts";

const log = getLogger("agentRuntime.pi");

const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const MODEL_METADATA_TIMEOUT_MS = 5000;

interface CatalogModel {
  id: string;
  contextWindow: number;
  image: boolean;
  maxCompletionTokens?: number;
}

type RawCatalogEntry = {
  id: string;
  context_length?: number;
  top_provider?: { max_completion_tokens?: number | null };
  architecture?: { input_modalities?: string[] };
};

const CATALOG_TTL_MS = 10 * 60_000;
/** An unreadable catalog is remembered this long, so an outage doesn't cost every caller a timeout. */
const CATALOG_FAILURE_TTL_MS = 60_000;
let catalogCache: { at: number; models: CatalogModel[] } | null = null;
let catalogFailure: { at: number; error: Error } | null = null;
let catalogInFlight: Promise<CatalogModel[]> | null = null;

/** OpenRouter's model catalog, cached for ten minutes; throws when it can't be read. */
export async function openRouterCatalog(now = Date.now()): Promise<CatalogModel[]> {
  if (catalogCache && now - catalogCache.at < CATALOG_TTL_MS) return catalogCache.models;
  if (catalogFailure && now - catalogFailure.at < CATALOG_FAILURE_TTL_MS) throw catalogFailure.error;
  catalogInFlight ??= fetchCatalog(now)
    .catch((err: unknown) => {
      catalogFailure = { at: now, error: err instanceof Error ? err : new Error(String(err)) };
      throw catalogFailure.error;
    })
    .finally(() => {
      catalogInFlight = null;
    });
  return catalogInFlight;
}

async function fetchCatalog(now: number): Promise<CatalogModel[]> {
  const res = await fetch(OPENROUTER_MODELS_URL, { signal: AbortSignal.timeout(MODEL_METADATA_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`OpenRouter models catalog returned ${res.status}`);
  const payload = (await res.json()) as { data?: RawCatalogEntry[] };
  const models = (payload.data ?? [])
    .filter((m) => typeof m.id === "string" && Number.isSafeInteger(m.context_length) && (m.context_length ?? 0) >= 4)
    .map((m) => ({
      maxCompletionTokens: m.top_provider?.max_completion_tokens ?? undefined,
      id: m.id,
      contextWindow: m.context_length!,
      image: m.architecture?.input_modalities?.includes("image") === true,
    }));
  catalogCache = { at: now, models };
  catalogFailure = null;
  return models;
}

/** Test seam: forget the cached catalog and any remembered failure. */
export function clearOpenRouterCatalog(): void {
  catalogCache = null;
  catalogFailure = null;
  catalogInFlight = null;
}

/**
 * The model's real context window from OpenRouter's catalog: a max_tokens equal to the full window makes
 * every prompt overflow. Falls back to `fallback` when the catalog can't be read; an unknown window throws.
 */
export async function resolveModelInfo(modelId: string, fallback: number): Promise<{ contextWindow: number; image: boolean; resolved: boolean; maxCompletionTokens?: number }> {
  try {
    const entry = (await openRouterCatalog()).find((m) => m.id === modelId);
    if (!entry) throw new Error(`model ${modelId} missing from the catalog`);
    log.info({ modelId, contextWindow: entry.contextWindow, image: entry.image }, "resolved model metadata from OpenRouter");
    return { contextWindow: entry.contextWindow, image: entry.image, resolved: true, maxCompletionTokens: entry.maxCompletionTokens };
  } catch (err) {
    if (!Number.isFinite(fallback) || fallback <= 0) {
      log.error({ modelId, err }, "cannot determine model context window; refusing to run without auto-compaction");
      throw new Error(`Cannot determine context window for ${modelId}`, { cause: err });
    }
    log.warn({ modelId, err, fallback }, "failed to resolve context window from OpenRouter catalog; using known fallback window");
    return { contextWindow: fallback, image: false, resolved: false };
  }
}

/** A reply may use at most this share of the window: a cap as large as the window overflows on any prompt. */
const MAX_OUTPUT_SHARE = 0.25;

export function maxOutputTokensFor(contextWindow: number, budget: number, maxCompletionTokens?: number): number {
  if (!Number.isSafeInteger(budget) || budget < 1) throw new Error("Invalid wiki output token budget");
  const cap = maxCompletionTokens && Number.isSafeInteger(maxCompletionTokens) && maxCompletionTokens > 0 ? maxCompletionTokens : Infinity;
  return Math.min(cap, budget, Math.floor(contextWindow * MAX_OUTPUT_SHARE));
}

/** Pi triggers compaction at `contextWindow - reserveTokens`; the trigger is capped at this share of the window. */
export const COMPACT_MAX_FILL = 0.75;

/** reserveTokens that puts Pi's compaction trigger at `compactTokens`, at most COMPACT_MAX_FILL of the window.
 *  Not floored at the model's maxTokens: ChatGPT models declare 128K of a 272K window, which would pull the
 *  trigger far below `compactTokens`; Pi's overflow recovery covers a rare reply that doesn't fit. */
export function reserveTokensFor(contextWindow: number, compactTokens: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) throw new Error(`Cannot auto-compact: unknown model context window (${contextWindow})`);
  return contextWindow - Math.min(compactTokens, Math.floor(contextWindow * COMPACT_MAX_FILL));
}

export function autoCompactionSettings(models: readonly { provider: string; id: string; contextWindow: number }[]) {
  if (!models.length) throw new Error("Cannot auto-compact without a model");
  const modelOverrides = Object.fromEntries(
    models.map((m) => [
      `${m.provider}/${m.id}`,
      {
        reserveTokens: reserveTokensFor(m.contextWindow, Infinity),
        keepRecentTokens: Math.min(20_000, Math.floor(m.contextWindow * 0.1)),
      },
    ]),
  );
  return {
    enabled: true,
    ...modelOverrides[`${models[0]!.provider}/${models[0]!.id}`]!,
    modelOverrides,
  };
}

type ToolSetSession = { getAllTools(): ReadonlyArray<{ name: string }>; getActiveToolNames(): string[]; dispose(): void };

/**
 * Throws (disposing the session) unless the session registered and activated exactly `expected`. Pi ships
 * codemode, tool_search and MCP as built-in extensions; this keeps any of them from reaching the model unnoticed.
 */
export function assertExactTools(session: ToolSetSession, expected: readonly string[], label: string): void {
  const want = [...expected].sort();
  const registered = session.getAllTools().map((t) => t.name).sort();
  const active = [...session.getActiveToolNames()].sort();
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((n, i) => n === b[i]);
  if (same(registered, want) && same(active, want)) return;
  session.dispose();
  throw new Error(`${label}: unexpected pi tool set (registered ${registered.join(",")}; active ${active.join(",")}; want ${want.join(",")})`);
}

/** Mirror Pi model turns and tool calls under the active invoke_agent span.
 * Keep content, tool arguments and results out of traces. */
export function createSessionSpans(modelId: string, knownTools: ReadonlySet<string>) {
  const toolSpans = new Map<string, Span>();
  let turnSpan: Span | null = null;

  function endTurn(usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined, finishReason: string, isError: boolean): void {
    if (!turnSpan) return;
    turnSpan.setAttribute("gen_ai.response.finish_reasons", [finishReason]);
    if (usage) {
      turnSpan.setAttribute("gen_ai.usage.input_tokens", usage.input + usage.cacheRead + usage.cacheWrite);
      turnSpan.setAttribute("gen_ai.usage.cache_read.input_tokens", usage.cacheRead);
      turnSpan.setAttribute("gen_ai.usage.cache_creation.input_tokens", usage.cacheWrite);
      turnSpan.setAttribute("gen_ai.usage.output_tokens", usage.output);
    }
    if (isError) {
      turnSpan.setAttribute("error.type", "_OTHER");
      turnSpan.setStatus({ code: SpanStatusCode.ERROR });
    }
  }

  return {
    handle(event: AgentSessionEvent): void {
      switch (event.type) {
        case "turn_start":
          turnSpan = tracer.startSpan(`chat ${modelId}`, {
            attributes: {
              "gen_ai.operation.name": "chat",
              "gen_ai.request.model": modelId,
              "gen_ai.provider.name": modelId.includes("/") ? modelId.split("/")[0] : "openrouter",
            },
          });
          break;
        case "turn_end":
          // Pi need not forward terminal stream updates. The final assistant message
          // carries usage for both successful and failed completions.
          if (event.message.role === "assistant") {
            const { usage, stopReason } = event.message;
            endTurn(usage, stopReason, stopReason === "error" || stopReason === "aborted");
          }
          turnSpan?.end();
          turnSpan = null;
          break;
        case "tool_execution_start":
          toolSpans.set(
            event.toolCallId,
            tracer.startSpan("execute_tool", {
              attributes: {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": knownTools.has(event.toolName) ? event.toolName : "unknown",
                "gen_ai.tool.call.id": event.toolCallId,
              },
            }),
          );
          break;
        case "tool_execution_end": {
          const span = toolSpans.get(event.toolCallId);
          if (span) {
            if (event.isError) {
              span.setAttribute("error.type", "_OTHER");
              span.setStatus({ code: SpanStatusCode.ERROR });
            }
            span.end();
            toolSpans.delete(event.toolCallId);
          }
          break;
        }
      }
    },
    /** Safety net: closes any span left open by an error path that skips its matching *_end event. */
    endAll(): void {
      turnSpan?.end();
      turnSpan = null;
      for (const span of toolSpans.values()) span.end();
      toolSpans.clear();
    },
  };
}
