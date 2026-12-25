// Fresh scheduled context reuses the durable compaction cut, without summarizing prior input.
import {
  buildManualCompactBoundary, createCompactBoundaryId, createMessageId,
  countContextPrefixMessages, type TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { legacySyntheticRuntimeMetadata } from "../../agent/message-history.js";
import { persistGeneration } from "./prompt-cache-reset.js";
import { forgetMainRequestUsageAfterCompaction } from "./prompt-cache-facts.js";

export const FRESH_SCHEDULED_CONTEXT = "A fresh scheduled provider session starts here. Earlier conversation is excluded.";

/** Called only by the admitted regular turn, before model switching or provider input. */
export async function applyFreshScheduledContext(runtime: AgentRuntimeInternal, trace: TraceContext): Promise<void> {
  if (!runtime.sessionStore) throw new Error("Fresh scheduled context requires durable session storage.");
  if (await runtime.sessionStore.readTarget({ sessionID: runtime.sessionId })) {
    throw new Error("Fresh scheduled context requires a task without a goal. Remove the goal before running this schedule.");
  }
  const generation = (runtime.promptCacheGeneration ?? 0) + 1;
  await persistGeneration(runtime.sessionStore, runtime.sessionId, generation);
  runtime.promptCacheGeneration = generation;
  const entries = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  const prefix = entries.slice(0, countContextPrefixMessages(entries));
  const summaryId = createMessageId();
  const boundary = buildManualCompactBoundary({
    boundaryId: createCompactBoundaryId(),
    summaryMessageId: summaryId,
    lastSummarizedMessageId: runtime.latestConversationMessageId,
    compactReason: "user_requested", phase: "pre_request", trigger: "manual",
    preCompactTokenCount: 0, postCompactTokenCount: 0,
    summarizedMessageCount: entries.length - prefix.length,
    traceContext: trace,
  });
  // Persist the cut first. A failed write leaves the current context intact. Hydration already
  // honors this boundary across restart and model/provider switching; no old summary is retained.
  await runtime.persistCompactSummary(summaryId, FRESH_SCHEDULED_CONTEXT, FRESH_SCHEDULED_CONTEXT, boundary, trace, {
    derivedFromExternalContent: false,
    scheduledFresh: true,
  });
  runtime.messageHistory.replaceMessages([...prefix, {
    message: { role: "user", content: FRESH_SCHEDULED_CONTEXT },
    metadata: legacySyntheticRuntimeMetadata(),
  }]);
  runtime.latestConversationMessageId = summaryId;
  runtime.pendingContextFitFrom = undefined;
  runtime.pendingModelSwitchHookContexts = [];
  runtime.readFileState.clear();
  runtime.pluginInstructions.resetSent();
  forgetMainRequestUsageAfterCompaction(runtime);
}
