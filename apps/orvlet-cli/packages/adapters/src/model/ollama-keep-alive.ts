// Ollama keep-alive for agent sessions (specs/local-model-agent-aids.md "Ollama keep-alive for
// agent sessions").
//
// Ollama's OpenAI-compatible `/v1` API has no `keep_alive` field, but a keep-alive set through the
// native `POST /api/generate` (no prompt: load only) stays with the loaded model until a request
// names another one, and `/v1` requests name none. So before each model request to a model with
// `properties.ollamaKeepAlive`, one such call is awaited. A failure is logged and the model request
// proceeds; the call is never retried and never replaces the `/v1` request.

import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";

const KEEP_ALIVE_VALUES = new Set(["30m", "2h", "-1"]);

export interface OllamaKeepAliveInput {
  readonly baseUrl: string | undefined;
  readonly modelId: string;
  readonly keepAlive: unknown;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly onFailure?: (message: string, details: Record<string, unknown>) => void;
}

/** Whether a keep-alive call is due for this request. */
export function wantsOllamaKeepAlive(input: Pick<OllamaKeepAliveInput, "baseUrl" | "keepAlive">): boolean {
  return (
    typeof input.keepAlive === "string" &&
    KEEP_ALIVE_VALUES.has(input.keepAlive) &&
    isLocalNetworkProviderBaseUrl(input.baseUrl)
  );
}

/** Sends the keep-alive call; resolves in every case except an aborted request. */
export async function sendOllamaKeepAlive(input: OllamaKeepAliveInput): Promise<void> {
  if (!wantsOllamaKeepAlive(input) || input.signal?.aborted) return;
  const origin = new URL(input.baseUrl!).origin;
  const keepAlive = input.keepAlive as string;
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  try {
    const response = await fetchImpl(`${origin}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        model: input.modelId,
        stream: false,
        keep_alive: keepAlive === "-1" ? -1 : keepAlive,
      }),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    await response.text().catch(() => "");
    if (!response.ok) {
      input.onFailure?.("Setting the Ollama keep-alive failed; the request continues", {
        model: input.modelId,
        status: response.status,
      });
    }
  } catch (error) {
    if (input.signal?.aborted) return;
    input.onFailure?.("Setting the Ollama keep-alive failed; the request continues", {
      model: input.modelId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
