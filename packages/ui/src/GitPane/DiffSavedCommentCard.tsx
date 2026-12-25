// Saved user review comment card rendered inside DiffViewer annotations or above a file's diff
// (specs/diff-review.md). Visually distinct from AI review findings.
import { useMemo, useState, type ReactNode } from "react";
import type { DiffLineAnnotation } from "@pierre/diffs";
import { CheckIcon, LoaderIcon, MessageSquareTextIcon, RotateCcwIcon, SendIcon, Trash2Icon } from "lucide-react";
import type { GitDiffResult, ReviewComment } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import {
  buildDiffLineAnnotations,
  diffAnnotationKey,
  getDiffCommentAnchorPosition,
  partitionDiffReviewComments,
} from "@/lib/diffAnnotations.js";
import { isReviewCommentReadOnly } from "@/lib/reviewComments.js";
import {
  ChangeReviewFindingCard,
  type ChangeReviewFindingActions,
} from "@/GitPane/ChangeReviewFindingCard.js";
import type { ChangeReviewFindingView } from "@/GitPane/useChangeReview.js";

export interface DiffSavedCommentActions {
  onToggleStatus: (comment: ReviewComment) => Promise<boolean>;
  onRemove: (commentId: string) => Promise<boolean>;
  /** Queues only this single open unsent comment to its review chat / task turn. */
  onQueueToNextTurn?: (commentId: string) => Promise<number>;
}

function formatLineBadge(comment: ReviewComment): string {
  const pos = getDiffCommentAnchorPosition(comment);
  if (!pos) return "";
  const range = pos.startLine === pos.endLine ? `Line ${pos.startLine}` : `Lines ${pos.startLine}–${pos.endLine}`;
  return pos.side === "deletions" ? `${range} (removed)` : range;
}

export function DiffSavedCommentCard({
  comment,
  actions,
  inline = true,
}: {
  comment: ReviewComment;
  actions: DiffSavedCommentActions;
  inline?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const resolved = comment.status === "resolved";
  const readOnly = isReviewCommentReadOnly(comment);
  const lines = formatLineBadge(comment);

  const run = async (work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="note"
      aria-label={`Your comment on ${lines || "diff"}`}
      tabIndex={-1}
      data-testid="diff-saved-comment"
      data-review-comment-id={comment.id}
      data-review-comment-status={comment.status}
      data-review-comment-inline={inline ? "true" : "false"}
      className={cn(
        "mx-2 my-1.5 flex flex-col gap-1.5 rounded-md border border-primary/35 border-l-2 border-l-primary bg-card px-3 py-2 font-sans whitespace-normal",
        resolved && "opacity-75",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <MessageSquareTextIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        <Badge variant="secondary" data-testid="diff-saved-comment-kind">
          Your comment
        </Badge>
        {resolved ? (
          <Badge variant="outline">Resolved</Badge>
        ) : comment.sentAt ? (
          <Badge variant="outline">Sent</Badge>
        ) : (
          <Badge variant="outline">Draft</Badge>
        )}
        <span className="ml-auto shrink-0 text-ui-sm text-foreground-subtle">{lines}</span>
      </div>
      <p
        className={cn(
          "whitespace-pre-wrap break-words text-ui-base",
          resolved ? "text-foreground-subtle line-through" : "text-foreground",
        )}
      >
        {comment.body}
      </p>
      {!inline ? (
        <p className="text-ui-sm text-foreground-subtle">Outside the visible diff hunks.</p>
      ) : null}
      <div className="flex items-center gap-1.5">
        {!resolved && !comment.sentAt && actions.onQueueToNextTurn ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            data-testid="diff-saved-comment-queue"
            onClick={() => void run(() => actions.onQueueToNextTurn!(comment.id))}
          >
            {busy ? <LoaderIcon className="animate-spin" /> : <SendIcon />}
            Queue for turn
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          data-testid="diff-saved-comment-toggle"
          onClick={() => void run(() => actions.onToggleStatus(comment))}
        >
          {resolved ? <RotateCcwIcon /> : <CheckIcon />}
          {resolved ? "Reopen" : "Resolve"}
        </Button>
        {!readOnly ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            aria-label="Delete saved comment"
            data-testid="diff-saved-comment-delete"
            onClick={() => void run(() => actions.onRemove(comment.id))}
          >
            <Trash2Icon />
            Delete
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function DiffSavedCommentCount({ count }: { count: number }) {
  return count > 0 ? (
    <span
      className="shrink-0 rounded-full border border-primary/40 bg-accent px-1.5 text-ui-xs text-foreground"
      data-testid="diff-saved-comment-count"
    >
      {count} {count === 1 ? "comment" : "comments"}
    </span>
  ) : null;
}

export function DiffFileSavedComments({
  comments,
  actions,
}: {
  comments: readonly ReviewComment[];
  actions: DiffSavedCommentActions | undefined;
}) {
  if (!actions || comments.length === 0) return null;
  return (
    <div className="w-full min-w-0 bg-background" data-testid="diff-file-saved-comments">
      {comments.map((comment) => (
        <DiffSavedCommentCard key={comment.id} comment={comment} actions={actions} inline={false} />
      ))}
    </div>
  );
}

/**
 * Memoizes combined inline DiffViewer annotations for a file's AI findings and saved user comments
 * without reallocating arrays when neither changed (preserving @pierre/diffs Shadow DOM memoization).
 */
export function useCombinedDiffAnnotations(params: {
  inlineFindings: readonly ChangeReviewFindingView[];
  findingActions: ChangeReviewFindingActions | undefined;
  savedComments: readonly ReviewComment[] | undefined;
  savedCommentActions: DiffSavedCommentActions | undefined;
  diffState: GitDiffResult | null;
  rendersInline: boolean;
}): {
  fileLevelComments: readonly ReviewComment[];
  annotationProps: {
    lineAnnotations?: DiffLineAnnotation<undefined>[];
    renderAnnotation?: (annotation: DiffLineAnnotation<undefined>) => ReactNode;
  };
} {
  const { inlineFindings, findingActions, savedComments, savedCommentActions, diffState, rendersInline } = params;
  const commentLayout = useMemo(
    () => partitionDiffReviewComments(savedComments, diffState, rendersInline),
    [diffState, rendersInline, savedComments],
  );
  const annotationProps = useMemo<{
    lineAnnotations?: DiffLineAnnotation<undefined>[];
    renderAnnotation?: (annotation: DiffLineAnnotation<undefined>) => ReactNode;
  }>(() => {
    const activeFindings = findingActions ? inlineFindings : [];
    const activeComments = savedCommentActions ? commentLayout.inlineComments : [];
    if (activeFindings.length === 0 && activeComments.length === 0) return {};
    const { lineAnnotations, buckets } = buildDiffLineAnnotations(activeFindings, activeComments);
    if (!lineAnnotations) return {};
    return {
      lineAnnotations,
      renderAnnotation: (annotation) => {
        const bucket = buckets.get(diffAnnotationKey(annotation.side, annotation.lineNumber));
        if (!bucket) return null;
        return (
          <div className="py-0.5">
            {savedCommentActions
              ? bucket.comments.map((comment) => (
                  <DiffSavedCommentCard key={comment.id} comment={comment} actions={savedCommentActions} />
                ))
              : null}
            {findingActions
              ? bucket.findings.map((finding) => (
                  <ChangeReviewFindingCard key={finding.id} finding={finding} actions={findingActions} />
                ))
              : null}
          </div>
        );
      },
    };
  }, [commentLayout.inlineComments, findingActions, inlineFindings, savedCommentActions]);

  return { fileLevelComments: commentLayout.fileLevelComments, annotationProps };
}
