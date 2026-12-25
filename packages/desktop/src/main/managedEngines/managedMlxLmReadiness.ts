import type { OwnedProcess } from "./managedEngineProcess.js";

/** One local inference fences background default-model loading before Running. */
export async function probeManagedMlxLm(options: {
  readonly origin: string;
  readonly modelPath: string;
  readonly deadline: number;
  readonly owned: OwnedProcess;
  readonly quitting: () => boolean;
  readonly ownsListener?: () => Promise<boolean>;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  const abort = new AbortController();
  const check = () => {
    if (options.quitting() || options.owned.exit || Date.now() >= options.deadline) {
      abort.abort(new Error("MLX LM loading completion was interrupted or exceeded the startup deadline."));
    }
  };
  check();
  const timer = setInterval(check, 25);
  try {
    const response = await options.fetchImpl(`${options.origin}/v1/completions`, {
      method: "POST", redirect: "error", signal: abort.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: options.modelPath, prompt: "Readiness probe.", max_tokens: 1, temperature: 0, stream: false }),
    });
    if (!response.ok) throw new Error("MLX LM loading completion failed.");
    const body: unknown = await response.json();
    if (!body || typeof body !== "object" || !("model" in body) || body.model !== options.modelPath
      || !("choices" in body) || !Array.isArray(body.choices) || body.choices.length !== 1
      || !body.choices.every((choice: unknown) => choice && typeof choice === "object" && "text" in choice && typeof choice.text === "string")
      || !("usage" in body) || !body.usage || typeof body.usage !== "object"
      || !("prompt_tokens" in body.usage) || !Number.isSafeInteger(body.usage.prompt_tokens) || Number(body.usage.prompt_tokens) <= 0
      || !("completion_tokens" in body.usage) || !Number.isSafeInteger(body.usage.completion_tokens)
      || Number(body.usage.completion_tokens) < 0 || Number(body.usage.completion_tokens) > 1) {
      throw new Error("MLX LM loading completion did not validate the selected model and token usage.");
    }
    const healthResponse = await options.fetchImpl(`${options.origin}/health`, { redirect: "error", signal: abort.signal });
    const health: unknown = healthResponse.ok ? await healthResponse.json() : null;
    if (!health || typeof health !== "object" || !("status" in health) || health.status !== "ok"
      || !await options.ownsListener?.()) throw new Error("MLX LM lost health or owned listener after loading completion.");
    check();
    abort.signal.throwIfAborted();
  } finally {
    clearInterval(timer);
  }
}
