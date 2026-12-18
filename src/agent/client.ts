import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { config } from "../config.ts";
import { secrets } from "../secrets.ts";

export function createModelClient(baseURL: string, apiKey: string, fetchFn?: typeof fetch) {
  const router = new URL(baseURL).origin === "https://openrouter.ai";
  const provider = createOpenRouter({
    baseURL: baseURL.replace(/\/+$/, ""),
    apiKey,
    fetch: fetchFn,
    compatibility: router ? "strict" : "compatible",
  });
  return (model: string) => provider.chat(model, router ? {
    provider: { data_collection: "deny" },
  } : {});
}

export const openaiProvider = createModelClient(config.openaiBaseUrl, secrets.OPENAI_API_KEY);
