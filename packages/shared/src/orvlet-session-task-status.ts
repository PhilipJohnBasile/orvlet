// ── Compatibility with the Old Agreement (Transitional Period)──────────────────────────────
// The remaining 1 The Export: deriveOrvletTaskStatusFromSessionSnapshot.
// The consumer: orvletTaskServiceAdapter/orvletTaskIndexSyncer/orvletSessionProjection (The old project).
import type { OrvletSessionStateSnapshot } from "./orvlet-protocol/index.js";
import { getOrvletUserVisibleMessages } from "./orvlet-session-visible-content.js";
import type { OrvletTaskMeta } from "./orvlet-task-types-core.js";
type OrvletTaskStatus = OrvletTaskMeta["status"];

function statusFromOrvletSession(
  status: OrvletSessionStateSnapshot["session"]["status"],
): OrvletTaskStatus {
  if (status === "running" || status === "waiting" || status === "paused") {
    return "running";
  }
  if (status === "error") return "error";
  if (status === "completed") return "completed";
  return undefined;
}

function hasBlockingActiveSnapshotRuntime(snapshot: OrvletSessionStateSnapshot): boolean {
  if (snapshot.runtime.activeTurnId || snapshot.runtime.activeTurnKind) {
    return true;
  }
  // projection.currentTurnId It was the last project turn The boundary will be retained after completion;
  // only runtime active Fields, permissions, or tool calls can prove that there is still a real blocking mode.
  if ((snapshot.projection.pendingPermissions ?? []).length > 0) {
    return true;
  }
  return (snapshot.projection.activeToolCalls ?? []).some(
    (toolCall) => toolCall.status === "pending" || toolCall.status === "running",
  );
}

function hasActiveSnapshotRuntime(snapshot: OrvletSessionStateSnapshot): boolean {
  return hasBlockingActiveSnapshotRuntime(snapshot);
}

function isToolCallContinuationFinish(finish: string | undefined): boolean {
  const normalized = finish?.trim().toLowerCase().replace(/_/g, "-");
  return normalized === "tool-calls";
}

function hasCompletedVisibleAssistantTurn(snapshot: OrvletSessionStateSnapshot): boolean {
  const visibleMessages = getOrvletUserVisibleMessages(snapshot.messages, {
    target: snapshot.projection.target,
  });
  const latestVisibleMessage = visibleMessages.at(-1);
  if (latestVisibleMessage?.info.role !== "assistant") {
    return false;
  }
  if (isToolCallContinuationFinish(latestVisibleMessage.info.finish)) {
    return false;
  }
  return typeof latestVisibleMessage.info.time.completed === "number";
}

export function deriveOrvletTaskStatusFromSessionSnapshot(
  snapshot: OrvletSessionStateSnapshot,
): OrvletTaskStatus {
  if (snapshot.projection.lastError) {
    return "error";
  }

  const status = statusFromOrvletSession(snapshot.session.status);
  if (status === "error" || status === "completed") {
    return status;
  }
  if (hasCompletedVisibleAssistantTurn(snapshot) && !hasBlockingActiveSnapshotRuntime(snapshot)) {
    // desktop continuous of session/read Dependency runtime projection.
    // Old projections are possible replay to model_streaming finish, missed turn_complete, causes currentTurnId
    // short or long-term stay. this time is permanent assistant There is already completed time, more than stale currentTurnId more authority.
    return "completed";
  }
  if (hasActiveSnapshotRuntime(snapshot)) {
    return status ?? "running";
  }
  return status;
}
