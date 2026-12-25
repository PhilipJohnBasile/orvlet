// A review finding shown in the Review pane (specs/change-review.md): inside the diff after the anchored
// line, or above the file's diff when it is outside the changed lines.
import { useMemo, useState, type ReactNode } from "react";
import { CheckIcon, LoaderIcon, SparklesIcon, WrenchIcon, XIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { changeReviewFindingPriority } from "@orvlet/shared/change-review";
import { CHANGE_REVIEW_SEVERITY_LABEL } from "@/lib/changeReview.js";
import type { ChangeReviewFindingView } from "@/GitPane/useChangeReview.js";

export interface ChangeReviewFindingActions {
  canFix: boolean;
  onFix: (finding: ChangeReviewFindingView) => Promise<boolean>;
  onDismiss: (findingId: string) => void;
}

export function ChangeReviewFindingCard({
  finding,
  actions,
  showPath = false,
}: {
  finding: ChangeReviewFindingView;
  actions: ChangeReviewFindingActions;
  /** Outside the Review pane (the /review dialog) there is no file header, so the card names the file. */
  showPath?: boolean;
}) {
  const priority = changeReviewFindingPriority(finding);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = `change-review-${finding.changePath}-${finding.id}`.replace(/[^A-Za-z0-9_-]/gu, "-");
  const lines =
    finding.startLine === finding.endLine
      ? `Line ${finding.startLine}`
      : `Lines ${finding.startLine}–${finding.endLine}`;

  const fix = async () => {
    setSending(true);
    setError(null);
    try {
      const accepted = await actions.onFix(finding);
      if (!accepted) setError("The task did not accept the finding. Try again.");
    } catch (fixError) {
      setError(fixError instanceof Error ? fixError.message : String(fixError));
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      role="note"
      aria-labelledby={titleId}
      data-testid="change-review-finding"
      data-finding-id={finding.id}
      tabIndex={-1}
      data-finding-line={finding.endLine}
      data-finding-anchored={finding.anchored ? "true" : "false"}
      className={cn(
        "mx-2 my-1.5 flex flex-col gap-1.5 rounded-md border border-border bg-card px-3 py-2 font-sans whitespace-normal",
        finding.stale && "opacity-70",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Badge variant="outline" className="gap-1 text-foreground-subtle" data-testid="change-review-finding-kind">
          <SparklesIcon className="size-3" aria-hidden="true" />
          AI finding
        </Badge>
        <Badge
          variant={priority === "P0" || priority === "P1" ? "destructive" : priority === "P2" ? "secondary" : "outline"}
          title={finding.priority ? `Priority ${priority}` : `Priority ${priority} (from the severity)`}
          data-testid="change-review-priority"
        >
          {priority}
        </Badge>
        <Badge variant={finding.severity === "high" ? "destructive" : finding.severity === "medium" ? "secondary" : "outline"}>
          {CHANGE_REVIEW_SEVERITY_LABEL[finding.severity]}
        </Badge>
        <span id={titleId} className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground" title={finding.title}>
          {finding.title}
        </span>
        <span className="shrink-0 text-ui-sm text-foreground-subtle">{lines}</span>
      </div>
      {finding.ruleIds && finding.ruleIds.length > 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="change-review-finding-rules">
          Applies review {finding.ruleIds.length === 1 ? "rule" : "rules"} {finding.ruleIds.join(", ")}
        </p>
      ) : null}
      {showPath ? <p className="truncate font-mono text-ui-sm text-foreground-subtle" title={finding.path}>{finding.path}</p> : null}
      {finding.body ? (
        <p className="whitespace-pre-wrap break-words text-ui-base text-foreground">{finding.body}</p>
      ) : null}
      {!finding.anchored ? (
        <p className="text-ui-sm text-foreground-subtle">Outside the changed lines.</p>
      ) : null}
      {finding.stale ? (
        <p className="text-ui-sm text-warning">The file changed after the review.</p>
      ) : null}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-1.5">
        {actions.canFix ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={sending || finding.sent || finding.stale}
            title={
              finding.stale
                ? "The file changed after the review. Review again to fix it."
                : "Ask the open task to fix this finding"
            }
            data-testid="change-review-fix"
            onClick={() => void fix()}
          >
            {sending ? <LoaderIcon className="animate-spin" /> : finding.sent ? <CheckIcon /> : <WrenchIcon />}
            {finding.sent ? "Sent to task" : "Fix"}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={`Dismiss finding: ${finding.title}`}
          data-testid="change-review-dismiss"
          onClick={() => actions.onDismiss(finding.id)}
        >
          <XIcon />
          Dismiss finding
        </Button>
      </div>
    </div>
  );
}

/** Review findings for one file (specs/change-review.md). */
export interface GitPaneChangeReviewFindings {
  findings: ChangeReviewFindingView[];
  actions: ChangeReviewFindingActions;
}

const EMPTY_FINDINGS: ChangeReviewFindingView[] = [];

interface FindingAnnotationProps {
  lineAnnotations?: Array<{ side: "additions"; lineNumber: number }>;
  renderAnnotation?: (annotation: { lineNumber: number }) => ReactNode;
}

/**
 * Splits a file's findings into inline cards (diff annotations after their line) and file-level
 * cards. Without an inline-capable renderer every finding is file-level.
 */
export function useChangeReviewFindingLayout(
  reviewFindings: GitPaneChangeReviewFindings | undefined,
  rendersInline: boolean,
): {
  findingList: ChangeReviewFindingView[];
  findingActions: ChangeReviewFindingActions | undefined;
  inlineFindings: ChangeReviewFindingView[];
  fileLevelFindings: ChangeReviewFindingView[];
  findingAnnotationProps: FindingAnnotationProps;
} {
  const findingList = reviewFindings?.findings ?? EMPTY_FINDINGS;
  const findingActions = reviewFindings?.actions;
  const { inlineFindings, fileLevelFindings } = useMemo(
    () =>
      rendersInline
        ? {
            inlineFindings: findingList.filter((finding) => finding.anchored),
            fileLevelFindings: findingList.filter((finding) => !finding.anchored),
          }
        : { inlineFindings: EMPTY_FINDINGS, fileLevelFindings: findingList },
    [findingList, rendersInline],
  );
  const findingAnnotationProps = useMemo<FindingAnnotationProps>(() => {
    if (!findingActions || inlineFindings.length === 0) return {};
    return {
      lineAnnotations: [...new Set(inlineFindings.map((finding) => finding.endLine))].map((lineNumber) => ({
        side: "additions" as const,
        lineNumber,
      })),
      renderAnnotation: (annotation: { lineNumber: number }) => (
        <div className="py-0.5">
          {inlineFindings
            .filter((finding) => finding.endLine === annotation.lineNumber)
            .map((finding) => (
              <ChangeReviewFindingCard key={finding.id} finding={finding} actions={findingActions} />
            ))}
        </div>
      ),
    };
  }, [findingActions, inlineFindings]);
  return { findingList, findingActions, inlineFindings, fileLevelFindings, findingAnnotationProps };
}

export function ChangeReviewFindingCount({ count }: { count: number }) {
  return count > 0 ? (
    <span
      className="shrink-0 rounded-full border border-border bg-card px-1.5 text-ui-xs text-foreground-subtle"
      data-testid="change-review-file-count"
    >
      {count} {count === 1 ? "finding" : "findings"}
    </span>
  ) : null;
}

/** Findings shown above the file's diff (outside the changed lines, or no inline renderer). */
export function ChangeReviewFileFindings({
  layout,
}: {
  layout: ReturnType<typeof useChangeReviewFindingLayout>;
}) {
  const actions = layout.findingActions;
  if (!actions || layout.fileLevelFindings.length === 0) return null;
  return (
    <div className="w-full min-w-0 bg-background" data-testid="change-review-file-findings">
      {layout.fileLevelFindings.map((finding) => (
        <ChangeReviewFindingCard key={finding.id} finding={finding} actions={actions} />
      ))}
    </div>
  );
}
