// Sticky transcript save state (specs/transcript-save-warning.md). The first failed write, or a
// runtime with no session store, publishes one memory-only event; nothing here retries or hides a failure.
import { SessionEventType } from "../deps.js";
import type { TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

export type TranscriptSaveState = { state: "failed" | "disabled"; since: number; reason?: string };

async function publish(
  runtime: AgentRuntimeInternal,
  next: TranscriptSaveState,
  traceContext: TraceContext,
): Promise<void> {
  runtime.transcriptSaveState = next;
  try {
    await runtime.appendEvent(runtime.createEvent(SessionEventType.TranscriptSaveChanged, next, traceContext), traceContext);
  } catch (error) {
    runtime.logger?.warn("Transcript save state could not be published", {
      event: "transcript_save.publish_failed",
      module: "core.runtime",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function reportTranscriptSaveFailure(
  runtime: AgentRuntimeInternal,
  error: unknown,
  traceContext: TraceContext,
): Promise<void> {
  if (runtime.transcriptSaveState?.state === "failed") return;
  const reason = (error instanceof Error ? error.message : String(error)).slice(0, 300);
  runtime.logger?.warn("Session transcript could not be saved", {
    event: "transcript_save.failed",
    module: "core.runtime",
    errorMessage: reason,
  });
  await publish(runtime, { state: "failed", since: Date.now(), ...(reason ? { reason } : {}) }, traceContext);
}

export async function reportTranscriptSaveDisabled(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  if (runtime.transcriptSaveState || runtime.config.ephemeral === true) return;
  await publish(runtime, { state: "disabled", since: Date.now() }, traceContext);
}
