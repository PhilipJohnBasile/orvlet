// turn_complete handling: token/cache statistics + result teardown.
//
// The two things are handled together because they come from one event; the app-events.ts switch stayed within max-lines by doing so.
import type React from "react";
import type { ModelUsageSummary } from "@orvlet/contracts";
import type { CacheStats, Message } from "./app-model.js";
import { cacheStatsFromPayload, usageFromPayload } from "./app-event-data.js";
import { projectedTranscriptHasResponse } from "./app-transcript-stream.js";
import { stringField } from "./state.js";

/**
 * turn_complete carries the authoritative `response`; only if the transcript **does not yet** contain it is this text added.
 *
 * Why it is necessary: notifications drive neither a submitPrompt code path nor applyResult-added results. Most
 * events have already streamed text out, but only when a tool was called, or it streamed in
 * mid-way; an error on a broken turn leaves no word—that is the only source of an answer.
 *
 * Why not double-write: the check is **by content**, not chronological. `projectedTranscriptHasResponse` already exists in
 * appendAgentResult as the same guard, so no matter how applyResult finishes first here, the other side will see
 * that the content is already present—same idea as with the event id (dedupe by content / identity, not by relying on order).
 *
 * But this comparison has a prerequisite: the guard only cleans `streamProjected` messages, so here the message
 * must **itself carry `streamProjected: true`**—otherwise, the user's "It was broken but turn_complete has
 * response" scenario will first add a normal message here, and then applyResult's guard does not see it and adds one,
 * so the same answer appears twice. For messages with no parts, `transcriptText` falls back to `content`, so no synthesis parts are needed.
 */
export function applyTurnCompleteFallbackResponse(
  payload: Record<string, unknown>,
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>,
): void {
  const response = stringField(payload, "response");
  if (!response || response.trim().length === 0) return;
  setMessages((current) =>
    projectedTranscriptHasResponse(current, response)
      ? current
      : [...current, { content: response, role: "agent", streamProjected: true }],
  );
}

export function applyTurnCompleteEvent(
  payload: Record<string, unknown>,
  setUsage: React.Dispatch<React.SetStateAction<ModelUsageSummary | undefined>>,
  setCacheStats: React.Dispatch<React.SetStateAction<CacheStats | undefined>>,
): void {
  const turnUsage = usageFromPayload(payload);
  if (turnUsage) setUsage(turnUsage);

  const cacheStats = cacheStatsFromPayload(payload);
  if (cacheStats) setCacheStats(cacheStats);
}
