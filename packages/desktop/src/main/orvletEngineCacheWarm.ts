import { orvletEngineWarmRequestSchema, orvletEngineWarmReceiptSchema, type OrvletEngineWarmRequest } from "@orvlet/shared/orvlet-engine";

/** Main captures the owned process port/token; UI supplies no endpoint or credential. */
export async function warmEngineCache(port: number, token: string, raw: OrvletEngineWarmRequest) {
  const request = orvletEngineWarmRequestSchema.parse(raw);
  const response = await fetch(`http://127.0.0.1:${port}/orvlet/cache/warm`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    // No max_tokens: the engine refuses max_tokens 0 (HTTP 400); the warm route itself never generates.
    body: JSON.stringify({ model: request.model, messages: [{ role: "user", content: request.prompt }], prompt_cache_key: request.cacheKey }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`The engine refused cache warming (HTTP ${response.status}). Check that this model is loaded with prompt reuse enabled and without parallel serving or a draft model.`);
  }
  const parsed = orvletEngineWarmReceiptSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error("The engine returned an invalid cache warming receipt.");
  return parsed.data;
}
