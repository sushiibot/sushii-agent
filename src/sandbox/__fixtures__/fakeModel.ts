import type { SandboxModel } from "../types.ts";

export interface FakeToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface FakeRequest {
  headers: Headers;
  body: any;
  /** The serialized body, for content checks that don't depend on message roles. */
  raw: string;
}

/** An OpenAI-compatible streaming endpoint that replies with `reply(turn)`: tool calls, or text. */
export function startFakeModel(reply: (turn: number, request: FakeRequest) => FakeToolCall[] | string | Promise<FakeToolCall[] | string>) {
  const requests: FakeRequest[] = [];
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const raw = await req.text();
      const request: FakeRequest = { headers: req.headers, body: JSON.parse(raw), raw };
      const turn = requests.push(request);
      const answer = await reply(turn, request);
      const delta = typeof answer === "string"
        ? { role: "assistant", content: answer }
        : {
          role: "assistant",
          tool_calls: answer.map((call, index) => ({
            index, id: `call_${turn}_${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        };
      const chunk = (choice: object, extra = {}) =>
        `data: ${JSON.stringify({ id: `chatcmpl-${turn}`, object: "chat.completion.chunk", created: 0, model: request.body.model, choices: [{ index: 0, ...choice }], ...extra })}\n\n`;
      const body = chunk({ delta, finish_reason: null }) +
        chunk({ delta: {}, finish_reason: typeof answer === "string" ? "stop" : "tool_calls" }, { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) +
        "data: [DONE]\n\n";
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const model: SandboxModel = {
    // Pi decides whether to add its attribution headers by looking for this host name anywhere in the URL.
    baseUrl: `http://127.0.0.1:${server.port}/openrouter.ai/v1`,
    apiKey: "test-key", id: "test/vision-model", contextWindow: 200_000, maxTokens: 4_000,
  };
  return { model, requests, stop: () => server.stop(true) };
}
