// Workspace-scoped jump request from ReviewCommentsPane / ReviewFilesList to the mounted GitPane
// (specs/diff-review.md). Requests expire quickly if no GitPane claims them so stale jumps never fire later.
import { useEffect, useRef } from "react";
import type { DiffSide } from "@/lib/diffLineText.js";

const REQUEST_TTL_MS = 10_000;

export interface ReviewDiffJumpRequest {
  workspaceKey: string;
  /** Workspace-relative or repo-relative path to reveal in the diff. */
  path: string;
  line?: number;
  side?: DiffSide;
  /** When set, GitPane brings the inline saved-comment card into view and focus. */
  commentId?: string;
}

interface Registration {
  workspaceKey: string;
  jump: (request: ReviewDiffJumpRequest) => void;
}

const registrations = new Set<Registration>();
let pending: { request: ReviewDiffJumpRequest; expiresAt: number } | null = null;

function tryDeliver(): void {
  if (!pending) return;
  if (pending.expiresAt < Date.now()) {
    pending = null;
    return;
  }
  const { request } = pending;
  for (const registration of registrations) {
    if (registration.workspaceKey === request.workspaceKey) {
      pending = null;
      registration.jump(request);
      return;
    }
  }
}

/** Asks the mounted GitPane for `request.workspaceKey` to expand `request.path` and reveal its comment/line. */
export function requestReviewDiffJump(request: ReviewDiffJumpRequest, now = Date.now()): void {
  pending = { request, expiresAt: now + REQUEST_TTL_MS };
  tryDeliver();
}

export function registerReviewDiffJumpTarget(registration: Registration): () => void {
  registrations.add(registration);
  tryDeliver();
  return () => {
    registrations.delete(registration);
  };
}

export function useReviewDiffJumpRequest(
  workspaceKey: string,
  jump: (request: ReviewDiffJumpRequest) => void,
): void {
  const jumpRef = useRef(jump);
  jumpRef.current = jump;
  useEffect(
    () =>
      registerReviewDiffJumpTarget({
        workspaceKey,
        jump: (request) => jumpRef.current(request),
      }),
    [workspaceKey],
  );
}
