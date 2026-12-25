// "Retry from here…" opens its dialog through the window root, which hosts one dialog for every
// pane (specs/trajectory-time-travel-row3408.md). The checkpoint and the scrubber's points are
// captured when the user asks.
import type { TrajectoryPoint } from "@/v4/trajectoryRetry.js";

export interface TrajectoryRetryRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
  title: string;
  points: TrajectoryPoint[];
  pointId: string;
}

const TRAJECTORY_RETRY_EVENT = "orvlet:trajectory-retry";

/** True when a dialog host took the request. */
export function requestTrajectoryRetry(request: TrajectoryRetryRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(TRAJECTORY_RETRY_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addTrajectoryRetryListener(listener: (request: TrajectoryRetryRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    if (event.defaultPrevented) return;
    const detail = (event as CustomEvent<unknown>).detail as Partial<TrajectoryRetryRequest> | null;
    if (!detail || typeof detail.workspacePath !== "string" || !detail.workspacePath.trim()) return;
    if (detail.workspaceIdentity !== undefined || "remoteSessionId" in detail) return;
    if (typeof detail.sessionId !== "string" || !detail.sessionId.trim()) return;
    if (!Array.isArray(detail.points) || typeof detail.pointId !== "string") return;
    if (!detail.points.some((point) => point && point.id === detail.pointId && (point.kind === "turn" || point.kind === "step"))) return;
    listener({
      workspacePath: detail.workspacePath,
      sessionId: detail.sessionId,
      title: typeof detail.title === "string" ? detail.title : "",
      points: detail.points,
      pointId: detail.pointId,
    });
    event.preventDefault();
  };
  window.addEventListener(TRAJECTORY_RETRY_EVENT, handler);
  return () => window.removeEventListener(TRAJECTORY_RETRY_EVENT, handler);
}
