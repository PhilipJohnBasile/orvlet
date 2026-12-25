import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import type {
  ColdEventMergeDiagnostic,
} from "./cold-event-merge-types.js";


export const MEMORY_ONLY_EVENT_TYPES = new Set<string>([
  // A fallback notice exists only as a live event; the transcript keeps which model answered.
  SessionEventType.ModelFallback,
  // Likewise the notice that a step was repeated without the images its model rejected.
  SessionEventType.ModelImagesOffloaded,
  // The resume-failed notice is live only; the agent turn keeps the persisted text of it (row 3227).
  SessionEventType.ExternalAgentResumeFallback,
  // The folder-trust notice is live only too; the agent turn keeps the persisted text of it (row 3115).
  SessionEventType.ExternalAgentFolderTrust,
  // Generic local replies remain live-only; tagged capacity notices have a separate durable entry.
  SessionEventType.ContextReloaded,
  // And the replies of `/cd` and `/pwd` (specs/core-slash-commands.md).
  SessionEventType.WorkingFolderReported,
  // And `/decide`'s reply (specs/typed-decisions.md).
  SessionEventType.DecisionReported,
  // Stream rule notices (specs/stream-rules.md) are live-only like fallback notices.
  SessionEventType.StreamRuleFired,
  // Routing and review loop notices (specs/model-routing-and-review-loops.md) are live-only too.
  SessionEventType.ModelRouted,
  SessionEventType.ModelRefused,
  SessionEventType.ReviewLoopResult,
  // Memory change markers (specs/agent-memory.md) are live notices too; the tool rows stay.
  SessionEventType.MemoryChanged,
  SessionEventType.MemoryChangeUndone,
  // So is the automatic recall marker (specs/memory-auto-recall.md).
  SessionEventType.MemoryRecalled,
  // A stop request means nothing once the agent process is gone (specs/stop.md, "Feedback").
  SessionEventType.TurnStopRequested,
  SessionEventType.SessionResumed,
  SessionEventType.SessionTitleUpdated,
  SessionEventType.SessionModeChanged,
  SessionEventType.PermissionRequested,
  SessionEventType.PermissionResolved,
  SessionEventType.PermissionDenied,
  // One retry of a denied call was admitted (specs/denied-action-retry.md); no retry survives a restart.
  SessionEventType.DeniedActionRetryAdmitted,
  SessionEventType.UserInputAutoResolutionUpdated,
  SessionEventType.PermissionReviewerUpdated,
  SessionEventType.BackgroundTaskStarted,
  SessionEventType.BackgroundTaskUpdated,
  SessionEventType.BackgroundTaskCompleted,
  // workflow run progress: authoritative facts are the dwf_event journal and in-memory events; durable transcript (message/part)
  // Never synthesize it; this is similar to BackgroundTask* — memory-only, but unclassified consequences are not lost events
  // (The base branch is kept the same), but each cold repair clears one unclassified diagnostic and "I really missed the dictionary"
  // The signal drowned.
  SessionEventType.DynamicWorkflowRunProgress,
  SessionEventType.TargetChanged,
  SessionEventType.RewindTriggered,
  // Derived from the store and session entries on every hydration (specs/interrupted-turns.md,
  // specs/advisor-model.md).
  SessionEventType.TurnInterruptionChanged,
  SessionEventType.AdvisorModelChanged,
  SessionEventType.TaskRoutingChanged,
  SessionEventType.TaskMemoryChanged,
  SessionEventType.AgentProfileDefaultsChanged,
  SessionEventType.TurnBriefChanged,
]);

export const TRANSCRIPT_DERIVED_EVENT_TYPES = new Set<string>([
  SessionEventType.SessionCreated,
  SessionEventType.TurnStarted,
  SessionEventType.ModelSelected,
  SessionEventType.ModelStreaming,
  SessionEventType.ModelComplete,
  SessionEventType.TurnFileChangesCaptured,
  SessionEventType.ToolCallScheduled,
  SessionEventType.ToolCallStarted,
  SessionEventType.ToolCallResult,
  SessionEventType.ToolCallError,
  SessionEventType.TurnComplete,
  SessionEventType.TurnError,
  SessionEventType.CompactStarted,
  SessionEventType.CompactCompleted,
  SessionEventType.CompactFailed,
  SessionEventType.TargetCompletionVerification,
  SessionEventType.SessionForked,
  SessionEventType.SubagentSpawned,
  SessionEventType.SubagentMessage,
  SessionEventType.SubagentStopped,
]);

export const HOOK_LIFECYCLE_EVENT_TYPES = new Set<string>([
  SessionEventType.HookRunStarted,
  SessionEventType.HookRunProgress,
  SessionEventType.HookRunCompleted,
  SessionEventType.HookRunFailed,
  SessionEventType.HookRunBlocked,
]);

export function hookInvocationTurnIds(events: readonly SessionEvent[]): Map<string, string> {
  const resolved = new Map<string, string>();
  const pending = new Set<string>();
  for (const event of events) {
    if (HOOK_LIFECYCLE_EVENT_TYPES.has(event.type)) {
      const invocationId = stringField(event.payload, "hookInvocationId");
      if (!invocationId) continue;
      const eventName = stringField(event.payload, "hookEventName");
      if (eventName === "SessionStart") {
        // The startup SessionStart may carry an untouched runtime turnId; only the following case holds
        // TurnStarted can be given a durable product turn once the async terminal analysis is complete.
        if (!resolved.has(invocationId)) pending.add(invocationId);
        continue;
      }
      if (event.turnId) {
        resolved.set(invocationId, String(event.turnId));
        pending.delete(invocationId);
      } else if (!resolved.has(invocationId)) {
        pending.add(invocationId);
      }
      continue;
    }
    if (event.type !== SessionEventType.TurnStarted || !event.turnId || pending.size === 0) {
      continue;
    }
    // model-only turns that maintain turn state (manual /compact, goal continuation) are not eligible to carry it
    // The SessionStart summary; a resume SessionStart must wait for the next user-visible actual turn to be placed.
    if (stringField(event.payload, "inputVisibility") === "model-only") continue;
    // The resume SessionStart comes first in Runtime, before the next real TurnStarted; cold merge must follow
    // The event order establishes the assignment; it cannot be appended to the end of the history, nor can the Renderer guess the last round.
    for (const invocationId of pending) resolved.set(invocationId, String(event.turnId));
    pending.clear();
  }
  return resolved;
}

export function recordDiagnostic(
  diagnostics: Map<ColdEventMergeDiagnostic["code"], ColdEventMergeDiagnostic>,
  code: ColdEventMergeDiagnostic["code"],
  event: SessionEvent,
): void {
  const existing = diagnostics.get(code);
  if (existing) {
    existing.count += 1;
    existing.eventTypes[event.type] = (existing.eventTypes[event.type] ?? 0) + 1;
    return;
  }
  diagnostics.set(code, {
    code,
    count: 1,
    eventTypes: { [event.type]: 1 },
  });
}

export function stringField(payload: unknown, key: string): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function stringArrayField(payload: unknown, key: string): string[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const value = (payload as Record<string, unknown>)[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}
