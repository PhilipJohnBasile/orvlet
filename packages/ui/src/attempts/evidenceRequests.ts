import type { ChangeReviewReviewer } from "@orvlet/shared/change-review";
/**
 * Requests to open the walkthrough dialog (specs/task-walkthrough.md) and the attempt dialogs
 * (specs/attempts.md). Menus, the Agent Manager and the sidebar ask; the shell's EvidenceHost owns
 * the dialogs and answers. A window event keeps callers free of any reference to the host.
 */
export interface EvidenceWorkspaceTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export type EvidenceRequest =
  | { kind: "walkthrough"; taskId: string; title?: string; target: EvidenceWorkspaceTarget }
  /** Read-only replay of a recorded task (specs/session-replay.md). */
  | { kind: "replay"; taskId: string; title?: string; target: EvidenceWorkspaceTarget; exportOnLoad?: true }
  /** A replay opened from a file; it is validated before it is requested. */
  | { kind: "replay-file"; replay: import("@orvlet/shared/session-replay").SessionReplay; fileName: string }
  | {
      kind: "run-attempts";
      target: EvidenceWorkspaceTarget;
      prompt?: string;
      /** `/boost` (specs/multi-agent-commands.md): checks and a comparing review, with this many attempts. */
      boost?: { attempts: number };
    }
  | { kind: "compare-attempts"; setId: string; target: EvidenceWorkspaceTarget }
  | {
      /** `/moa <prompt>` (specs/mixture-of-agents.md). */
      kind: "mixture-of-agents";
      target: EvidenceWorkspaceTarget;
      prompt: string;
      proposers?: Array<{ providerId: string; modelId: string }>;
      aggregator?: { providerId: string; modelId: string };
      /** The task's model: the aggregator's default. */
      currentModel?: { providerId: string; modelId: string };
    }
  | {
      /** `/review [branch|commit|range]` (specs/multi-agent-commands.md). */
      kind: "review-revision";
      target: EvidenceWorkspaceTarget;
      revision: string;
      /** The task that ran `/review`; Fix sends findings to it. */
      taskId?: string;
      /** `--parallel` or `--models`: 2–3 parallel reviewers (specs/multi-agent-commands.md). */
      reviewers?: ChangeReviewReviewer[];
      /** The `/review` model setting for the one reviewer ("Review delivery"). */
      reviewModel?: { providerId: string; modelId: string };
    };

const EVIDENCE_EVENT = "orvlet:evidence-request";

/** Returns false when no host handled the request, so the caller can explain. */
export function requestEvidence(request: EvidenceRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(EVIDENCE_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addEvidenceRequestListener(listener: (request: EvidenceRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as EvidenceRequest | null;
    if (!detail || typeof detail !== "object" || !("kind" in detail) || event.defaultPrevented) return;
    event.preventDefault();
    listener(detail);
  };
  window.addEventListener(EVIDENCE_EVENT, handler);
  return () => window.removeEventListener(EVIDENCE_EVENT, handler);
}
