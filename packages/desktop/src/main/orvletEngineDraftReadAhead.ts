import { createHash } from "node:crypto";
import {
  orvletEngineDraftReceiptSchema,
  orvletEngineDraftRequestSchema,
  type OrvletEngineDraftReceipt,
  type OrvletEngineDraftRequest,
} from "@orvlet/shared/orvlet-engine";

/**
 * Row 2142: the conversation's prompt-cache partition key. The CLI derives the same value from the
 * session id (`derivePromptCacheKey`, adapters/model/prompt-cache-key.ts), so the read-ahead prefills
 * the partition the sent turn will ask for. The session id itself never leaves Main.
 */
export function conversationPromptCacheKey(sessionId: string): string {
  return `orvlet-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;
}

/**
 * Main captures the owned process port/token; the renderer supplies no endpoint or credential.
 * The request is loopback only and short-lived: a typing read-ahead never waits for a turn.
 */
export async function draftEngineReadAhead(
  port: number,
  token: string,
  raw: OrvletEngineDraftRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<OrvletEngineDraftReceipt> {
  const request = orvletEngineDraftRequestSchema.parse(raw);
  const response = await fetchImpl(`http://127.0.0.1:${port}/v1/draft`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      model: request.model,
      messages: request.messages,
      draft: request.draft,
      prompt_cache_key: conversationPromptCacheKey(request.sessionId),
    }),
  });
  if (!response.ok) {
    // The engine's own reason (a short JSON error) makes a refusal diagnosable; it holds no prompt text.
    const reason = (await response.text().catch(() => "")).replace(/\s+/gu, " ").trim().slice(0, 300);
    throw new Error(`The engine refused the draft read-ahead (HTTP ${response.status}${reason ? `: ${reason}` : ""}).`);
  }
  const parsed = orvletEngineDraftReceiptSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error("The engine returned an invalid draft read-ahead receipt.");
  return parsed.data;
}
