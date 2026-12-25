// Saved workspace review comments import bar for SubmitPullRequestReviewDialog (specs/diff-review.md).
import { Button } from "@/components/ui/button.js";
import {
  describeSavedReviewCommentSkipReason,
  type SavedReviewCommentImportPlan,
} from "./importSavedReviewComments.js";

export function SavedReviewCommentsImportPanel({
  plan,
  loadingDiff,
  hasDiff,
  pending,
  onImport,
}: {
  plan: SavedReviewCommentImportPlan;
  loadingDiff: boolean;
  hasDiff: boolean;
  pending: boolean;
  onImport: () => void;
}) {
  if (plan.candidateCount === 0) return null;

  return (
    <div
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-2.5"
      data-testid="git-pr-review-saved-comments"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-sm font-medium text-foreground">
          Saved workspace review comments ({plan.candidateCount})
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="git-pr-review-import-saved"
          disabled={pending || loadingDiff || !hasDiff || plan.staleHead || plan.importable.length === 0}
          onClick={onImport}
        >
          Import saved comments ({plan.importable.length})
        </Button>
      </div>
      {plan.staleHead ? (
        <p role="alert" className="text-ui-sm text-warning" data-testid="git-pr-review-import-stale">
          The pull request head commit changed since this dialog opened. Close and reopen Review to
          import saved comments against the latest diff.
        </p>
      ) : null}
      {!loadingDiff && hasDiff && !plan.staleHead && plan.importable.length === 0 && plan.alreadyStaged.length > 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="git-pr-review-import-staged">
          All eligible saved comments are staged.
        </p>
      ) : null}
      {!loadingDiff && hasDiff && !plan.staleHead && plan.skipped.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="git-pr-review-import-skipped">
          <p className="text-ui-sm text-warning">
            {plan.skipped.length} saved {plan.skipped.length === 1 ? "comment" : "comments"} could
            not be matched to this PR diff:
          </p>
          <ul className="flex flex-col gap-0.5 text-ui-xs text-foreground-subtle">
            {plan.skipped.map((item) => (
              <li key={item.comment.id} className="truncate font-mono">
                {item.path}:{item.line} — {describeSavedReviewCommentSkipReason(item.reason)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
