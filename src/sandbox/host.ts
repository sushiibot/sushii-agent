import { config } from "../config.ts";
import type { SandboxHost } from "../core/contracts.ts";
import { secrets } from "../secrets.ts";
import { createSidecarBackend } from "./sidecarClient.ts";

export function createConfiguredSandboxHost(): SandboxHost | undefined {
  const { socketPath, maxConcurrent, model, contextLimit, maxOutputTokens } = config.sandbox;
  if (!socketPath) return undefined;
  return {
    backend: createSidecarBackend(socketPath),
    maxConcurrent,
    model: {
      baseUrl: config.openaiBaseUrl,
      apiKey: secrets.OPENAI_API_KEY,
      id: model,
      contextWindow: contextLimit,
      maxTokens: maxOutputTokens,
    },
  };
}
