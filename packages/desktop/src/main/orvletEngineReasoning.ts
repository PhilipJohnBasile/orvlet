import { createHash } from "node:crypto";
import { isOrvletEngineBaseUrl, type EngineReasoningEndResult } from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineSupervisor } from "./orvletEngine.js";

/**
 * Stop thinking for tasks on the Orvlet Engine (specs/orvlet-engine-cache-and-reasoning.md,
 * "Reasoning control"). The agent sends every request of a session with the prompt cache key
 * `orvlet-` + 32 hexadecimal characters of SHA-256 of the session id (apps/orvlet-cli
 * `derivePromptCacheKey`, specs/provider-neutral-models.md "Prompt cache keys"). Main derives the
 * same key and asks its own running engine to end that request's reasoning. The session id never
 * leaves Main; the engine never starts for this.
 */
export function orvletSessionPromptCacheKey(sessionId: string): string | undefined {
  const session = sessionId.trim();
  if (!session) return undefined;
  return `orvlet-${createHash("sha256").update(session).digest("hex").slice(0, 32)}`;
}

export async function endOrvletEngineReasoning(
  supervisor: OrvletEngineSupervisor | null,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<EngineReasoningEndResult> {
  const key = orvletSessionPromptCacheKey(sessionId);
  if (!key) return { ok: false, reason: "no-request", message: "This task has no running request." };
  if (!supervisor || supervisor.state().process !== "running") {
    return { ok: false, reason: "not-running", message: "The Orvlet Engine is not running." };
  }
  try {
    // Running already, so this returns its endpoint without starting anything.
    const endpoint = await supervisor.endpoint();
    if (!isOrvletEngineBaseUrl(endpoint.baseUrl)) {
      return { ok: false, reason: "failed", message: "The Orvlet Engine endpoint is not a loopback address." };
    }
    const response = await fetchImpl(`${endpoint.baseUrl}/chat/completions/control`, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reasoning_end", prompt_cache_key: key }),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => undefined)) as { error?: { message?: unknown } } | undefined;
    const detail = typeof body?.error?.message === "string" ? body.error.message.slice(0, 500) : undefined;
    if (response.status === 404) {
      return { ok: false, reason: "no-request", message: "This task has no running Orvlet Engine request." };
    }
    if (response.status === 409) {
      return { ok: false, reason: "not-thinking", message: detail ?? "The model is not thinking now." };
    }
    return { ok: false, reason: "failed", message: detail ?? `The Orvlet Engine answered ${response.status}.` };
  } catch (error) {
    return { ok: false, reason: "failed", message: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
  }
}
