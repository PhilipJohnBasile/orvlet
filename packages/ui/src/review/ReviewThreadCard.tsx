import { memo } from "react";
import { CheckIcon, MessageSquarePlusIcon, MessageSquareTextIcon, RotateCcwIcon, SendIcon } from "lucide-react";
import type { ReviewAnchorResolution, ReviewComment } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { reviewAnchorLabel, reviewAnchorQuote } from "@/lib/reviewComments.js";
import { formatPrReviewCommentForChat } from "./prReviewCommentChat.js";

export interface ReviewThreadCardProps {
  comment: ReviewComment;
  resolution?: ReviewAnchorResolution;
  author?: string | null;
  onToggleStatus: () => void;
  onQueueToNextTurn?: () => void;
  onAddToChat?: (markdown: string) => void;
  queueDisabled?: boolean;
  onJumpToAnchor?: () => void;
}

function commentLocation(comment: ReviewComment, resolution?: ReviewAnchorResolution): {
  path?: string;
  line?: number;
  endLine?: number;
} {
  const anchor = comment.anchor;
  if (anchor.kind === "diff") {
    return {
      path: anchor.path,
      line: resolution?.startLine ?? anchor.startLine,
      ...(anchor.endLine ? { endLine: anchor.endLine } : {}),
    };
  }
  if (anchor.kind === "code") {
    return {
      path: anchor.path,
      line: resolution?.startLine ?? anchor.startLine,
      ...(anchor.endLine ? { endLine: anchor.endLine } : {}),
    };
  }
  if (anchor.kind === "artifact" || anchor.kind === "json" || anchor.kind === "element") {
    return { path: anchor.path };
  }
  return {};
}

function ReviewThreadCardImpl({
  comment,
  resolution,
  author,
  onToggleStatus,
  onQueueToNextTurn,
  onAddToChat,
  queueDisabled = false,
  onJumpToAnchor,
}: ReviewThreadCardProps) {
  const quote = reviewAnchorQuote(comment.anchor);
  const resolved = comment.status === "resolved";
  const anchorLabel = `${reviewAnchorLabel(comment.anchor)}${resolution?.state === "moved" && resolution.startLine ? ` → line ${resolution.startLine}` : ""}`;
  const location = commentLocation(comment, resolution);

  return (
    <article
      data-testid="review-thread-card"
      data-thread-status={comment.status}
      className="space-y-2 rounded-xl border border-border bg-card p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <MessageSquareTextIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
          {onJumpToAnchor ? (
            <button
              type="button"
              data-testid="review-thread-anchor-link"
              className="min-w-0 truncate rounded-sm text-left font-mono text-ui-xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onJumpToAnchor}
              title={`Jump to ${anchorLabel}`}
            >
              {anchorLabel}
            </button>
          ) : (
            <span className="truncate font-mono text-ui-xs text-foreground">
              {anchorLabel}
            </span>
          )}
          {resolution?.state === "moved" ? (
            <span className="rounded-sm bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
              moved
            </span>
          ) : null}
          {resolution?.state === "outdated" ? (
            <span className="rounded-sm bg-warning/15 px-1.5 py-0.5 text-ui-xs text-warning">
              outdated
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onAddToChat ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="review-thread-add-to-chat"
              onClick={() =>
                onAddToChat(
                  formatPrReviewCommentForChat({
                    ...location,
                    author: author ?? null,
                    body: comment.body,
                    diffExcerpt: quote ?? null,
                  }),
                )
              }
              className="h-6 px-2 text-ui-xs text-foreground-subtle hover:text-foreground"
            >
              <MessageSquarePlusIcon className="size-3" aria-hidden="true" />
              Add to chat
            </Button>
          ) : null}
          {!resolved && onQueueToNextTurn && !comment.sentAt ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={queueDisabled}
              data-testid="review-thread-queue"
              onClick={onQueueToNextTurn}
              className="h-6 px-2 text-ui-xs"
            >
              <SendIcon className="size-3" aria-hidden="true" />
              Queue for turn
            </Button>
          ) : null}
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={resolved ? "Reopen thread" : "Resolve thread"}
            onClick={onToggleStatus}
          >
            {resolved ? (
              <RotateCcwIcon className="size-3.5" aria-hidden="true" />
            ) : (
              <CheckIcon className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        </div>
      </div>

      {quote ? (
        <pre className="overflow-x-auto rounded-md border border-border/70 bg-surface/60 px-2.5 py-1.5 font-mono text-ui-xs text-foreground-subtle">
          <code>{quote}</code>
        </pre>
      ) : null}

      <p className="whitespace-pre-wrap text-ui-sm text-foreground">{comment.body}</p>
    </article>
  );
}

export const ReviewThreadCard = memo(ReviewThreadCardImpl);
