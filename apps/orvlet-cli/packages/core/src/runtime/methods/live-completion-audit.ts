import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { LiveCompletionAudit } from "@orvlet/shared/transcript-failure-audit";
import type { AgentRuntimeInternal } from "../internal.js";

const active = new WeakMap<AgentRuntimeInternal, { turnId: SessionEvent["turnId"]; audit: LiveCompletionAudit }>();

export function observeCompletionAudit(runtime: AgentRuntimeInternal, event: SessionEvent): void {
  if (!event.turnId) return;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  if (payload.source === "subagent" || payload.parentToolCallId || payload.childSessionId) return;
  if (event.type === SessionEventType.TurnStarted) {
    active.set(runtime, { turnId: event.turnId, audit: new LiveCompletionAudit() });
    return;
  }
  const state = active.get(runtime);
  if (!state || event.turnId !== state.turnId) return;
  const id = payload.toolCallId;
  switch (event.type) {
    case SessionEventType.ToolCallScheduled:
      if (typeof id === "string" && typeof payload.toolName === "string") state.audit.schedule(id, payload.toolName);
      break;
    case SessionEventType.ToolCallResult:
    case SessionEventType.ToolCallError: {
      const result = payload.result as { success?: boolean; isError?: boolean } | undefined;
      if (typeof id === "string") state.audit.settle(id,
        event.type === SessionEventType.ToolCallResult && result?.success === true && !result.isError);
      break;
    }
    case SessionEventType.TurnComplete: {
      active.delete(runtime);
      if (typeof payload.response !== "string") return;
      const start = performance.now();
      const outcome = state.audit.finish(payload.response);
      runtime.logger?.info("Completion advisory", {
        event: "turn.completion_advisory", scope: runtime.config.parentSessionId ? "subagent" : "parent",
        outcome, durationMs: performance.now() - start,
      });
      break;
    }
    case SessionEventType.TurnError:
      active.delete(runtime);
      break;
  }
}
