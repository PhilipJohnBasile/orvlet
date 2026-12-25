// Row 3496 (specs/multi-agent-surface-consolidation-row3496.md): the Review
// destination. `/boost` (RunAttemptsDialog) and `/review`
// (RevisionReviewDialog) are two modes of one surface; this component is the
// single entry point EvidenceHost uses for both evidence kinds. The dialogs
// themselves, their props, and their saved state are unchanged — only the
// routing is consolidated.
import type { AttemptSetSnapshot } from "@orvlet/shared";
import type { ChangeReviewReviewer } from "@orvlet/shared/change-review";
import type { EvidenceWorkspaceTarget } from "@/attempts/evidenceRequests.js";
import { RevisionReviewDialog } from "@/attempts/RevisionReviewDialog.js";
import { RunAttemptsDialog } from "@/attempts/RunAttemptsDialog.js";

export type ReviewSurfaceProps =
  | {
      readonly mode: "boost";
      readonly target: EvidenceWorkspaceTarget;
      readonly initialPrompt?: string;
      readonly boost?: { attempts: number };
      readonly onClose: () => void;
      readonly onStarted: (set: AttemptSetSnapshot) => void;
    }
  | {
      readonly mode: "revision";
      readonly target: EvidenceWorkspaceTarget;
      readonly revision: string;
      readonly taskId?: string;
      readonly reviewers?: ChangeReviewReviewer[];
      readonly reviewModel?: { providerId: string; modelId: string };
      readonly onClose: () => void;
    };

export function ReviewSurface(props: ReviewSurfaceProps) {
  if (props.mode === "boost") {
    return (
      <div data-surface="review" data-review-mode="boost">
        <RunAttemptsDialog
          target={props.target}
          {...(props.initialPrompt ? { initialPrompt: props.initialPrompt } : {})}
          {...(props.boost ? { boost: props.boost } : {})}
          onClose={props.onClose}
          onStarted={props.onStarted}
        />
      </div>
    );
  }
  return (
    <div data-surface="review" data-review-mode="revision">
      <RevisionReviewDialog
        target={props.target}
        revision={props.revision}
        {...(props.taskId ? { taskId: props.taskId } : {})}
        {...(props.reviewers ? { reviewers: props.reviewers } : {})}
        {...(props.reviewModel ? { reviewModel: props.reviewModel } : {})}
        onClose={props.onClose}
      />
    </div>
  );
}
