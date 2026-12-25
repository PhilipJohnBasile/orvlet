import type { PullRequestWatchView } from "@orvlet/shared";

export type WorkspacePrPillTone = "ready" | "failing" | "waiting";

export interface WorkspacePrStatusPillInfo {
  label: string;
  tone: WorkspacePrPillTone;
  prNumber: number;
}

export function resolveWorkspacePrStatusPill(
  watches: Record<string, PullRequestWatchView>,
  workspaceKey: string,
): WorkspacePrStatusPillInfo | null {
  const matching = Object.values(watches).filter(
    (watch) =>
      watch.workspaceKey === workspaceKey &&
      watch.status !== "merged" &&
      watch.status !== "closed" &&
      watch.status !== "unknown",
  );
  if (matching.length === 0) return null;

  // Prioritize failing/actionable states first, then ready to merge, then waiting on review.
  const failing = matching.find(
    (watch) =>
      watch.status === "ci-failing" ||
      watch.status === "conflicts" ||
      watch.status === "changes-requested",
  );
  if (failing) {
    return {
      label: failing.status === "changes-requested" ? "Changes requested" : "Checks failing",
      tone: "failing",
      prNumber: failing.number,
    };
  }

  const ready = matching.find(
    (watch) => watch.status === "mergeable" || watch.status === "approved",
  );
  if (ready) {
    return {
      label: "Ready to merge",
      tone: "ready",
      prNumber: ready.number,
    };
  }

  const waiting = matching.find((watch) => watch.status === "checks-pending");
  if (waiting) {
    return {
      label: "Waiting on review",
      tone: "waiting",
      prNumber: waiting.number,
    };
  }

  return null;
}

export interface AttentionTaskCandidate {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
  unread: boolean;
  pinned?: boolean;
  needsAttention?: boolean;
}

/**
 * Selects the next unread, needs-attention, or pinned task in cycle order
 * (starting strictly after `currentTaskId`, wrapping around).
 */
export function findNextAttentionTask(input: {
  candidates: readonly AttentionTaskCandidate[];
  currentTaskId: string | null | undefined;
}): AttentionTaskCandidate | null {
  const prioritized = input.candidates.filter(
    (item) => item.unread || item.needsAttention || item.pinned,
  );
  if (prioritized.length === 0) return null;
  if (!input.currentTaskId) return prioritized[0] ?? null;
  const currentIndex = prioritized.findIndex((item) => item.taskId === input.currentTaskId);
  if (currentIndex < 0) return prioritized[0] ?? null;
  return prioritized[(currentIndex + 1) % prioritized.length] ?? null;
}
