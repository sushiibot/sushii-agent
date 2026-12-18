import { join } from "node:path";
import { type Span, SpanStatusCode } from "@opentelemetry/api";
import { config } from "../../config.ts";
import { getLogger } from "../../logger.ts";
import { secrets } from "../../secrets.ts";
import { tracer } from "../../telemetry.ts";
import { assertExactTools, autoCompactionSettings, maxOutputTokensFor, resolveModelInfo } from "./piShared.ts";
import { wikiContext, wikiToolPolicy } from "./toolPolicy.ts";
import { createEmbedAttachmentTool } from "./embedTool.ts";
import type { WikiRepo } from "./git.ts";
import { commitAndPush, withCleanWikiCheckout } from "./git.ts";
import { findBrokenLinks } from "./linkCheck.ts";
import { WIKI_SYNC_SYSTEM_PROMPT } from "./prompt.ts";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

const logger = getLogger("wiki-sync:pi");
const sessionLogger = getLogger("wiki-sync:pi:session");

const PROVIDER_ID = "sushii-openrouter";
const WIKI_SYNC_TOOLS = ["read", "edit", "write", "grep", "find", "ls", "commit_and_push", "embed_attachment"];

// Bound a looping session across all retries, including automatic tool continuations.
const MAX_TURNS = 128;
const MAX_EMPTY_TURN_RETRIES = 2;
const CONTINUE_NUDGE_PROMPT =
  "Your last response had no final text. If you're not finished, continue working. If you are finished, call commit_and_push (or explain in text why there's nothing to change).";

/** Log lifecycle metadata only; prompts, model text and tool payloads can contain messages. */
function logSessionEvent(log: ReturnType<typeof getLogger>, event: AgentSessionEvent): void {
  switch (event.type) {
    case "turn_start":
      log.info("turn started");
      break;
    case "tool_execution_start":
      log.info({ toolCallId: event.toolCallId, toolName: event.toolName }, "tool call started");
      break;
    case "tool_execution_end":
      log.info(
        { toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError },
        "tool call finished",
      );
      break;
    case "turn_end":
      if (event.message.role === "assistant") log.info({ reason: event.message.stopReason }, "turn done");
      break;
  }
}

/**
 * Mirrors session events into OTel child spans nested under the caller's active span (the
 * "invoke_agent" span from sweep.ts, via ambient AsyncLocalStorage context -- no context
 * threading needed here). A span only exports once it *ends*, so the still-open parent span
 * alone gives no in-flight visibility; per-turn and per-tool-call spans do, since each closes
 * and exports within seconds even while the sweep as a whole is still running.
 *
 * Span/attribute names follow the OpenTelemetry GenAI semantic conventions (still
 * "Development" stability as of this writing -- see
 * github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/gen-ai-spans.md
 * and gen-ai-agent-spans.md): a "chat" span per model turn, an "execute_tool" span per tool
 * call. The spec has no concept of a "turn" as distinct from "chat" -- one chat span per model
 * completion is the closest standard fit for what this harness calls a turn.
 *
 * Deliberately excludes prompt/completion/tool-argument content from span attributes (sizes
 * only). Logs follow the same rule.
 */
function createSessionSpans() {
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
          turnSpan = tracer.startSpan(`chat ${config.wikiSync.model}`, {
            attributes: {
              "gen_ai.operation.name": "chat",
              "gen_ai.request.model": config.wikiSync.model,
              "gen_ai.provider.name": config.wikiSync.model.includes("/") ? config.wikiSync.model.split("/")[0] : "openrouter",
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
                "gen_ai.tool.name": event.toolName,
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

export interface WikiSyncRunResult {
  finalText: string;
  commitSha: string | null;
}

/**
 * Runs one Pi coding-agent turn against the wiki repo checkout. Imports the SDK lazily so its
 * ~14MB of transitive deps only load for guilds that actually have wiki-sync enabled.
 */
export async function runWikiSyncSession(opts: { repo: WikiRepo; prompt: string; inboxDir: string; wikiId: string; runId: string }): Promise<WikiSyncRunResult> {
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, defineTool } = await import(
    "@earendil-works/pi-coding-agent"
  );
  const { Type } = await import("typebox");

  let commitSha: string | null = null;
  // Whether the sweep saw an actual commit/push failure (vs. legitimately nothing to commit).
  // sweep.ts only advances its watermark past a batch of messages once the session finishes
  // without one of these — a push failure must not look identical to "nothing changed".
  let commitError: Error | null = null;

  const commitAndPushTool = defineTool({
    name: "commit_and_push",
    label: "Commit & Push",
    executionMode: "sequential",
    description:
      "Stage all changes in the wiki repo, commit with the given message, and push to origin. Call this once, after all edits (including your changelog entry) are done.",
    parameters: Type.Object({
      message: Type.String({ description: "Commit message describing what changed and why." }),
    }),
    execute: async (_toolCallId, params) => {
      if (commitSha || commitError) {
        return {
          content: [{ type: "text" as const, text: "A push was already attempted. End this session." }],
          details: { sha: commitSha },
          isError: true,
        };
      }
      // Deterministic check, not a prompted "double check your relative links" instruction --
      // there's no human review before this pushes, so a model that forgets (or checks the
      // wrong path) would otherwise ship a dead link straight to the wiki. Blocks the commit
      // outright rather than warning, since the model can still fix it in the same turn.
      // Fails closed: if the checker itself can't run (e.g. lychee missing from the image),
      // that's treated the same as finding broken links rather than silently skipping the gate.
      try {
        const broken = await findBrokenLinks(opts.repo.dir);
        if (broken.length > 0) {
          const list = broken.map((b) => `- ${b.file}: [${b.target}] -- ${b.reason}`).join("\n");
          return {
            content: [{ type: "text" as const, text: `Commit blocked: broken link(s):\n${list}` }],
            details: { sha: null },
            isError: true,
          };
        }
      } catch (err) {
        // Unlike broken links themselves (a wiki-content problem the model can fix and retry),
        // the checker failing to run at all is an infra problem -- e.g. lychee missing from the
        // image. Treated the same as a push failure so the session throws and sweep.ts leaves
        // the watermark untouched, retrying this batch once the checker works again, rather than
        // silently skipping it.
        commitError = err instanceof Error ? err : new Error(String(err));
        logger.error({ wikiId: opts.wikiId, runId: opts.runId, err: commitError }, "link check failed to run");
        return {
          content: [{ type: "text" as const, text: `Commit blocked: link check failed to run: ${commitError.message}` }],
          details: { sha: null },
          isError: true,
        };
      }

      // Appended in code, not asked of the model -- guarantees every commit is traceable to the
      // session that produced it (Grafana lifecycle logs/traces)
      // regardless of whether the model remembers to include it or formats it consistently.
      const message = `${params.message as string}\n\nSync-run: ${opts.runId}`;
      try {
        commitSha = await commitAndPush(opts.repo, message);
      } catch (err) {
        commitError = err instanceof Error ? err : new Error(String(err));
        return {
          content: [{ type: "text" as const, text: `Commit/push failed: ${commitError.message}` }],
          details: { sha: null },
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: commitSha ? `Committed and pushed as ${commitSha}` : "Nothing to commit — working tree was clean.",
          },
        ],
        details: { sha: commitSha },
      };
    },
  });

  const embedAttachmentTool = createEmbedAttachmentTool(defineTool, Type, opts.repo.dir, opts.inboxDir);

  const modelRuntime = await ModelRuntime.create({
    authPath: join(config.wikiSync.agentDir, "auth.json"),
    modelsPath: join(config.wikiSync.agentDir, "models.json"),
  });

  // Registered directly on the runtime (not via an extension factory): extensions loaded
  // through a resourceLoader only get bound to a live modelRuntime as part of session
  // creation, which happens after createAgentSession() has already resolved its initial
  // model — registering here first avoids that ordering trap entirely.
  //
  // samplingParams carries OpenRouter's data_collection: "deny" on every request — Discord's
  // ToS requires opting message content out of model training, and Pi's typed provider config
  // has no dedicated field for it (verified against pi-ai's request builder), but samplingParams
  // is merged into the request body as-is for openai-completions providers.
  // sendSessionAffinityHeaders opts into pi-ai's session-affinity support (off by default): it
  // sends the AgentSession's own sessionId as `x-session-id` on every request, auto-detected as
  // the OpenRouter header format from baseUrl. That's what shows up as the request's session in
  // OpenRouter's dashboard/activity view -- no manual id plumbing needed here.
  // Independent of the main agent's model: wiki-sync now reads image/PDF attachments
  // materialized into the inbox, so its model must accept image input.
  const known = modelRuntime.getModel("openrouter", config.wikiSync.model);
  const fallback = config.wikiSync.model === "deepseek/deepseek-v4.1-flash" ? config.wikiSync.contextLimit : 0;
  const info = await resolveModelInfo(config.wikiSync.model, known?.contextWindow ?? fallback);
  const { contextWindow } = info;
  const image = info.resolved ? info.image : known?.input.includes("image") ?? Boolean(fallback);
  if (!image) throw new Error(`Wiki model ${config.wikiSync.model} requires image input for attachments`);
  // Capped against the resolved contextWindow, not used as-is -- config.wikiSync.maxOutputTokens
  // is a per-turn output budget we control, not the model's own max_completion_tokens (which
  // OpenRouter reports as equal to its context window for this model; sending that directly as
  // max_tokens is what made every prompt + max_tokens combination overflow the real ceiling).
  const maxTokens = maxOutputTokensFor(contextWindow, config.wikiSync.maxOutputTokens, info.maxCompletionTokens ?? known?.maxTokens);
  modelRuntime.registerProvider(PROVIDER_ID, {
    name: "sushii OpenRouter",
    baseUrl: config.openaiBaseUrl,
    apiKey: secrets.OPENAI_API_KEY,
    api: "openai-completions",
    models: [
      {
        id: config.wikiSync.model,
        name: config.wikiSync.model,
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens,
        samplingParams: { provider: { data_collection: "deny" } },
        compat: { sendSessionAffinityHeaders: true },
      },
    ],
  });

  const model = modelRuntime.getModel(PROVIDER_ID, config.wikiSync.model);
  if (!model) throw new Error(`wiki-sync model ${PROVIDER_ID}/${config.wikiSync.model} failed to register`);

  // The checkout contains model-written files. Never execute its extensions or load
  // supplemental system prompts, project settings, prompts or skills from it.
  const settingsManager = SettingsManager.inMemory({
    compaction: autoCompactionSettings([model]),
  });
  const agentsFiles = await wikiContext(opts.repo.dir);
  const loader = new DefaultResourceLoader({
    cwd: opts.repo.dir,
    agentDir: config.wikiSync.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: WIKI_SYNC_SYSTEM_PROMPT,
    appendSystemPrompt: [],
    agentsFilesOverride: () => ({ agentsFiles }),
    extensionFactories: [wikiToolPolicy(opts.repo.dir, opts.inboxDir)],
  });
  await loader.reload();
  if (loader.getExtensions().errors.length || !loader.getExtensions().extensions.some((e) => e.handlers.has("tool_call"))) {
    throw new Error("Could not load wiki filesystem policy");
  }

  const { session } = await createAgentSession({
    cwd: opts.repo.dir,
    agentDir: config.wikiSync.agentDir,
    model,
    modelRuntime,
    resourceLoader: loader,
    settingsManager,
    tools: WIKI_SYNC_TOOLS,
    excludeTools: ["bash", "ask_question"],
    customTools: [commitAndPushTool, embedAttachmentTool],
    sessionManager: SessionManager.inMemory(opts.repo.dir),
  });
  assertExactTools(session, WIKI_SYNC_TOOLS, "wiki-sync");

  const eventLog = sessionLogger.child({ wikiId: opts.wikiId });
  const spans = createSessionSpans();
  let finalText = "";
  let stopReason: string | undefined;
  let turns = 0;
  session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "turn_start" && ++turns > MAX_TURNS) void session.abort();
    // Pi resolves prompt() even on some errors. Only the final assistant turn counts:
    // tool calls, private reasoning and intermediate text cannot stand in for completion.
    if (event.type === "turn_end" && event.message.role === "assistant") {
      stopReason = event.message.stopReason;
      finalText = event.message.content.map((c) => c.type === "text" ? c.text : "").join("").trim();
    }
    logSessionEvent(eventLog, event);
    spans.handle(event);
  });

  try {
    return await withCleanWikiCheckout(opts.repo, async () => {
      for (let attempt = 0; attempt <= MAX_EMPTY_TURN_RETRIES; attempt++) {
        stopReason = undefined;
        finalText = "";
        await session.prompt(attempt ? CONTINUE_NUDGE_PROMPT : opts.prompt);
        if (commitError) throw commitError;
        // A confirmed push is durable even if the post-push summary is interrupted.
        if (commitSha) break;
        if (turns > MAX_TURNS) throw new Error("Wiki session exceeded its turn limit");
        if (stopReason !== "stop") throw new Error(`Wiki session failed to finish (${stopReason ?? "missing response"})`);
        if (finalText) break;
      }
      if (!commitSha && !finalText) throw new Error("Wiki session produced no final response");
      logger.info({ wikiId: opts.wikiId, commitSha, turns }, "session finished");
      return { finalText, commitSha };
    }, () => Boolean(commitSha));
  } finally {
    spans.endAll();
    session.dispose();
  }
}
