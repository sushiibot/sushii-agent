import { expect, test } from "bun:test";
import { createModelClient } from "./client.ts";

test("chat honors the configured endpoint and only sends routing policy to OpenRouter", async () => {
  for (const endpoint of ["https://openrouter.ai/api/v1", "http://localhost:9999/v1"]) {
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return Response.json({
        id: "test", model: "fake", created: 1,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }) as unknown as typeof fetch;
    const model = createModelClient(endpoint + "/", "dummy", fake)("fake");
    await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }] });
    expect(requests[0].url).toBe(endpoint + "/chat/completions");
    expect(requests[0].body.provider).toEqual(endpoint.includes("openrouter.ai") ? { data_collection: "deny" } : undefined);
  }
});
