// "Review changes" from the command palette (specs/change-review.md). The palette opens the Review
// pane of the visible workspace and asks it to start a review. The request waits a few seconds for
// that workspace's Review pane to mount; it is dropped when nothing takes it, so a stale request can
// never start a review later.
import { useEffect, useRef } from "react";

const REQUEST_TTL_MS = 10_000;

interface Registration {
  workspaceKey: string;
  start: () => void;
  enabled: () => boolean;
}

const registrations = new Set<Registration>();
let pending: { workspaceKey: string; expiresAt: number } | null = null;

function tryDeliver(): void {
  if (!pending) return;
  if (pending.expiresAt < Date.now()) {
    pending = null;
    return;
  }
  const request = pending;
  for (const registration of registrations) {
    if (registration.workspaceKey === request.workspaceKey && registration.enabled()) {
      pending = null;
      registration.start();
      return;
    }
  }
}

/** Asks the Review pane of `workspaceKey` (`workspaceIdentity?.trim() || workspacePath`) to review. */
export function requestChangeReview(workspaceKey: string, now = Date.now()): void {
  pending = { workspaceKey, expiresAt: now + REQUEST_TTL_MS };
  tryDeliver();
}

/** Registers a mounted Review pane so a palette request can start its review. */
export function registerChangeReviewTarget(registration: Registration): () => void {
  registrations.add(registration);
  tryDeliver();
  return () => {
    registrations.delete(registration);
  };
}

export function useChangeReviewOpenRequest(workspaceKey: string, start: () => void, enabled: boolean): void {
  const startRef = useRef(start);
  startRef.current = start;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  useEffect(
    () =>
      registerChangeReviewTarget({
        workspaceKey,
        start: () => startRef.current(),
        enabled: () => enabledRef.current,
      }),
    [workspaceKey],
  );
  // The pane may mount before its changes load; deliver once it can review.
  useEffect(() => {
    if (enabled) tryDeliver();
  }, [enabled]);
}

const OPEN_REVIEW_PANE_EVENT = "orvlet:code-review-command";

/**
 * `/code-review` in a task's composer (specs/change-review.md, "Findings card"): asks the window that
 * shows `workspaceKey` to open its Review pane and review the changes. Returns whether it was taken.
 */
export function requestCodeReviewCommand(workspaceKey: string): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(OPEN_REVIEW_PANE_EVENT, { detail: { workspaceKey }, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/** The workspace shell answers `/code-review` for the workspace it shows. */
export function addCodeReviewCommandListener(listener: (workspaceKey: string) => boolean): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as { workspaceKey?: unknown } | null;
    if (typeof detail?.workspaceKey !== "string" || !detail.workspaceKey) return;
    if (listener(detail.workspaceKey)) event.preventDefault();
  };
  window.addEventListener(OPEN_REVIEW_PANE_EVENT, handler);
  return () => window.removeEventListener(OPEN_REVIEW_PANE_EVENT, handler);
}
