// Review changes status row in the Review pane (specs/change-review.md): the action, progress with
// elapsed time and Stop, the summary with tokens and cost, and failures with Try again.
import { useEffect, useState } from "react";
import { LoaderIcon, ScanSearchIcon, SquareIcon, XIcon } from "lucide-react";
import { computeChangeReviewVerdict, formatChangeReviewVerdict } from "@orvlet/shared/change-review";
import { Button } from "@/components/ui/button.js";
import {
  describeChangeReviewPhase,
  formatChangeReviewSummary,
  formatChangeReviewUsage,
  formatElapsed,
} from "@/lib/changeReview.js";
import type { ChangeReviewController } from "@/GitPane/useChangeReview.js";
import { ChangeReviewRulesNote } from "@/GitPane/ChangeReviewRulesNote.js";

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function GitPaneChangeReviewBar({
  review,
  disabledReason,
}: {
  review: ChangeReviewController;
  /** Why Review changes is unavailable (no reviewable source or no changes); null when available. */
  disabledReason: string | null;
}) {
  const entry = review.entry;
  const running = entry?.status === "running";
  const now = useNow(running);

  return (
    <div className="flex flex-col gap-1 px-3 pb-2" data-testid="change-review-bar">
      <div className="flex min-w-0 items-center gap-1.5">
        {running ? (
          <>
            <LoaderIcon className="size-3.5 shrink-0 animate-spin text-foreground-subtle" aria-hidden />
            <span
              role="status"
              aria-live="polite"
              className="min-w-0 flex-1 truncate text-ui-sm text-foreground"
              data-testid="change-review-status"
            >
              Reviewing changes — {describeChangeReviewPhase(entry.phase, entry.detail ?? undefined)}
            </span>
            <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtle">
              {formatElapsed(now - entry.startedAt)}
            </span>
            <Button type="button" size="sm" variant="outline" onClick={review.stop} data-testid="change-review-stop">
              <SquareIcon />
              Stop
            </Button>
          </>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabledReason !== null}
              title={disabledReason ?? "Ask a read-only reviewer to look for defects in these changes"}
              onClick={review.start}
              data-testid="change-review-start"
            >
              <ScanSearchIcon />
              {entry?.status === "failed" ? "Try again" : entry ? "Review again" : "Review changes"}
            </Button>
            {entry ? (
              <span
                role="status"
                aria-live="polite"
                className="min-w-0 flex-1 truncate text-ui-sm text-foreground"
                data-testid="change-review-status"
              >
                {entry.status === "done"
                  ? formatChangeReviewSummary(review.visibleFindingCount)
                  : entry.status === "stopped"
                    ? "Review stopped"
                    : `Review failed: ${entry.error ?? "unknown error"}`}
              </span>
            ) : disabledReason ? (
              <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">{disabledReason}</span>
            ) : null}
            {entry ? (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="ml-auto"
                aria-label="Clear review"
                title="Clear review"
                onClick={review.clear}
                data-testid="change-review-clear"
              >
                <XIcon />
              </Button>
            ) : null}
          </>
        )}
      </div>
      {entry?.status === "done" ? (
        <p className="text-ui-sm text-foreground" data-testid="change-review-verdict">
          {formatChangeReviewVerdict(
            computeChangeReviewVerdict(entry.findings.filter((finding) => !entry.dismissedIds.includes(finding.id))),
          )}
        </p>
      ) : null}
      {entry?.status === "done" && entry.summary ? (
        <p className="whitespace-pre-wrap text-ui-sm text-foreground-subtle" data-testid="change-review-summary">
          {entry.summary}
        </p>
      ) : null}
      {entry?.status === "done" ? <ChangeReviewRulesNote rules={entry.reviewRules} /> : null}
      {entry?.status === "done" ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="change-review-details">
          {[
            `${entry.reviewed.length} ${entry.reviewed.length === 1 ? "file" : "files"} reviewed`,
            entry.model ? entry.model.modelId : null,
            formatChangeReviewUsage(entry.usage, entry.costUsd),
            entry.skipped.length > 0
              ? `${entry.skipped.length} not reviewed: ${entry.skipped
                  .slice(0, 3)
                  .map((item) => `${item.path} (${item.reason})`)
                  .join(", ")}${entry.skipped.length > 3 ? ", …" : ""}`
              : null,
            entry.droppedCount > 0
              ? `${entry.droppedCount} invalid ${entry.droppedCount === 1 ? "finding" : "findings"} ignored`
              : null,
            !review.canFix && review.visibleFindingCount > 0 ? "Open a task in this project to send findings to it" : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      ) : null}
    </div>
  );
}
