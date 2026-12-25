// The task's review comments (specs/review-feedback.md, "Interface"): open first, then resolved,
// with Resolve / Reopen, Edit and Delete, and one action that sends the open comments to the task
// as structured feedback.
import { useState } from "react";
import { CheckIcon, PencilIcon, RotateCcwIcon, SendIcon, Trash2Icon } from "lucide-react";
import type { ReviewAnchorResolution, ReviewComment } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { useReviewAnchorStates } from "@/hooks/useReviewAnchorStates.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import {
  getReviewAnchorJumpTarget,
  isReviewCommentReadOnly,
  reviewAnchorLabel,
  reviewAnchorQuote,
  selectCommentsToSend,
  summarizeReviewFiles,
  visibleReviewFiles,
  type ReviewAnchorJumpTarget,
} from "@/lib/reviewComments.js";
import { ReviewFilesList, useReviewFilesDone } from "@/review/ReviewFilesList.js";
import { ReviewCommentForm } from "@/review/ReviewCommentForm.js";
import { ReviewThreadCard } from "@/review/ReviewThreadCard.js";
import {
  ResolvedDiffThreadBadge,
  type PrDiffReviewThread,
} from "@/review/ResolvedDiffThreadBadge.js";

export function ReviewCommentsPane({
  tab,
  onJumpToLocation,
}: {
  tab: ArtifactSidePaneTab;
  onJumpToLocation?: (target: ReviewAnchorJumpTarget) => void;
}) {
  const state = useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
  });
  const anchorStates = useReviewAnchorStates(state.comments, tab.workspacePath, tab.workspaceIdentity, tab.remoteSessionId);
  const [sending, setSending] = useState(false);
  const [threadMode, setThreadMode] = useState(false);
  const filesDone = useReviewFilesDone(tab.taskId);
  const files = visibleReviewFiles(summarizeReviewFiles(state.comments), filesDone.done);
  const open = state.comments.filter((comment) => comment.status === "open");
  const resolved = state.comments.filter((comment) => comment.status === "resolved");
  const resolvedDiffThreads: PrDiffReviewThread[] = resolved.flatMap((comment) => {
    if (comment.anchor.kind !== "diff") return [];
    const anchor = comment.anchor;
    const threadComments = [
      {
        id: comment.id,
        author: "Reviewer",
        body: comment.body,
        createdAt: new Date(comment.createdAt).toISOString(),
        diffExcerpt: anchor.code || null,
      },
      ...(comment.agentReply
        ? [
            {
              id: `${comment.id}:reply`,
              author: "Agent",
              body: comment.agentReply.text,
              createdAt: comment.agentReply.at ? new Date(comment.agentReply.at).toISOString() : null,
            },
          ]
        : []),
    ];
    return [
      {
        id: comment.id,
        path: anchor.path,
        line: anchor.startLine,
        endLine: anchor.endLine,
        side: anchor.side === "deletions" ? ("left" as const) : ("right" as const),
        resolved: true,
        comments: threadComments,
      },
    ];
  });
  const resolvedNonDiff = resolved.filter((comment) => comment.anchor.kind !== "diff");
  const unsent = selectCommentsToSend(state.comments, "unsent");

  const send = async (mode: "unsent" | "allOpen", commentIds?: readonly string[]) => {
    if (sending) return;
    setSending(true);
    const count = await state.send(mode, commentIds ? { commentIds } : undefined);
    setSending(false);
    if (count > 0) toast(count === 1 ? "Sent 1 comment to its review chat" : `Sent ${count} comments to their review chats`);
  };

  const handleSelectFile = onJumpToLocation
    ? (path: string) => {
        const firstMatching =
          state.comments.find(
            (comment) =>
              comment.status === "open" &&
              (comment.anchor.kind === "diff" || comment.anchor.kind === "code" || comment.anchor.kind === "artifact" || comment.anchor.kind === "json" || comment.anchor.kind === "element") &&
              comment.anchor.path === path,
          ) ??
          state.comments.find(
            (comment) =>
              (comment.anchor.kind === "diff" || comment.anchor.kind === "code" || comment.anchor.kind === "artifact" || comment.anchor.kind === "json" || comment.anchor.kind === "element") &&
              comment.anchor.path === path,
          );
        const target = firstMatching ? getReviewAnchorJumpTarget(firstMatching, anchorStates.get(firstMatching.id)) : null;
        onJumpToLocation(target ?? { path, anchorKind: "code" });
      }
    : undefined;

  return (
    <div className="h-full min-h-0 overflow-y-auto bg-background px-4 py-4" data-testid="review-comments-pane">
      <div className="mx-auto w-full max-w-3xl space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 flex-1 text-ui-lg font-medium text-foreground">Review comments</h2>
          {state.comments.length > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="review-comments-thread-toggle"
              onClick={() => setThreadMode((prev) => !prev)}
            >
              {threadMode ? "Compact list" : "Thread cards"}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={sending || unsent.length === 0}
            aria-busy={sending || undefined}
            data-testid="review-comments-send"
            onClick={() => void send("unsent")}
          >
            <SendIcon className="size-3.5" aria-hidden="true" />
            {unsent.length > 1
              ? `Queue all unsent (${unsent.length})`
              : unsent.length === 1
                ? "Send 1 open comment"
                : "Send 0 open comments"}
          </Button>
          {open.length > unsent.length ? (
            <Button type="button" size="sm" variant="outline" disabled={sending} onClick={() => void send("allOpen")}>
              Send all open
            </Button>
          ) : null}
        </div>
        {!state.available ? (
          <p className="text-ui-base text-foreground-subtle">Comments are not available for this task on this host.</p>
        ) : state.loading && state.comments.length === 0 ? (
          <p className="text-ui-base text-foreground-subtle">Loading comments…</p>
        ) : state.comments.length === 0 ? (
          <p className="text-ui-base text-foreground-subtle">
            No comments yet. Select text in an artifact or the plan, or use Comment… on a diff line or a code search
            result.
          </p>
        ) : null}
        {state.error ? (
          <p role="alert" className="text-ui-base text-destructive">
            {state.error}
          </p>
        ) : null}
        <ReviewFilesList files={files} onDone={filesDone.markDone} onSelectFile={handleSelectFile} />
        {threadMode ? (
          <div className="space-y-2.5" data-testid="review-thread-cards-list">
            {[...open, ...resolvedNonDiff].map((comment) => {
              const resolution = anchorStates.get(comment.id);
              const jumpTarget = onJumpToLocation ? getReviewAnchorJumpTarget(comment, resolution) : null;
              return (
                <ReviewThreadCard
                  key={comment.id}
                  comment={comment}
                  resolution={resolution}
                  queueDisabled={sending}
                  onToggleStatus={() =>
                    void state.update(comment.id, {
                      status: comment.status === "resolved" ? "open" : "resolved",
                    })
                  }
                  onQueueToNextTurn={
                    comment.anchor.kind !== "image"
                      ? () => void send("unsent", [comment.id])
                      : undefined
                  }
                  onJumpToAnchor={
                    jumpTarget && onJumpToLocation ? () => onJumpToLocation(jumpTarget) : undefined
                  }
                />
              );
            })}
            {resolvedDiffThreads.length > 0 ? (
              <ResolvedDiffThreadBadge
                threads={resolvedDiffThreads}
                workspacePath={tab.workspacePath}
                workspaceIdentity={tab.workspaceIdentity}
                taskId={tab.taskId}
                onReopen={(threadId) => void state.update(threadId, { status: "open" })}
              />
            ) : null}
          </div>
        ) : (
          <>
            <CommentGroup
              title="Open"
              comments={open}
              state={state}
              anchorStates={anchorStates}
              sending={sending}
              onQueueSingle={(commentId) => void send("unsent", [commentId])}
              onJumpToLocation={onJumpToLocation}
            />
            <CommentGroup
              title="Resolved"
              comments={resolved}
              state={state}
              anchorStates={anchorStates}
              sending={sending}
              onQueueSingle={(commentId) => void send("unsent", [commentId])}
              onJumpToLocation={onJumpToLocation}
            />
          </>
        )}
      </div>
    </div>
  );
}

function CommentGroup({
  title,
  comments,
  state,
  anchorStates,
  sending,
  onQueueSingle,
  onJumpToLocation,
}: {
  title: string;
  comments: readonly ReviewComment[];
  state: ReturnType<typeof useReviewComments>;
  anchorStates: ReadonlyMap<string, ReviewAnchorResolution>;
  sending: boolean;
  onQueueSingle: (commentId: string) => void;
  onJumpToLocation?: (target: ReviewAnchorJumpTarget) => void;
}) {
  if (comments.length === 0) return null;
  return (
    <section className="space-y-2" aria-label={`${title} comments`}>
      <h3 className="text-ui-sm font-medium text-foreground-subtle">{`${title} (${comments.length})`}</h3>
      <ul className="space-y-2">
        {comments.map((comment) => (
          <CommentRow
            key={comment.id}
            comment={comment}
            state={state}
            resolution={anchorStates.get(comment.id)}
            sending={sending}
            onQueueSingle={onQueueSingle}
            onJumpToLocation={onJumpToLocation}
          />
        ))}
      </ul>
    </section>
  );
}

function CommentRow({
  comment,
  state,
  resolution,
  sending,
  onQueueSingle,
  onJumpToLocation,
}: {
  comment: ReviewComment;
  state: ReturnType<typeof useReviewComments>;
  resolution: ReviewAnchorResolution | undefined;
  sending: boolean;
  onQueueSingle: (commentId: string) => void;
  onJumpToLocation?: (target: ReviewAnchorJumpTarget) => void;
}) {
  const [editing, setEditing] = useState(false);
  const quote = reviewAnchorQuote(comment.anchor);
  const resolved = comment.status === "resolved";
  const jumpTarget = onJumpToLocation ? getReviewAnchorJumpTarget(comment, resolution) : null;
  const anchorLabel = `${reviewAnchorLabel(comment.anchor)}${resolution?.state === "moved" && resolution.startLine ? ` → line ${resolution.startLine}` : ""}`;
  return (
    <li
      className="space-y-1.5 rounded-lg border border-border bg-card px-3 py-2"
      data-testid="review-comment"
      data-review-comment-status={comment.status}
    >
      <div className="flex min-w-0 items-center gap-2">
        {jumpTarget && onJumpToLocation ? (
          <button
            type="button"
            data-testid="review-comment-anchor-link"
            className="min-w-0 flex-1 truncate rounded-sm text-left font-mono text-ui-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onJumpToLocation(jumpTarget)}
            title={`Jump to ${anchorLabel}`}
          >
            {anchorLabel}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-foreground-subtle">
            {anchorLabel}
          </span>
        )}
        {resolution?.state === "moved" ? (
          <span className="shrink-0 text-ui-sm text-foreground-subtle" data-testid="review-comment-moved">
            moved
          </span>
        ) : null}
        {resolution?.state === "outdated" ? (
          <span className="shrink-0 text-ui-sm text-warning" data-testid="review-comment-outdated">
            outdated
          </span>
        ) : null}
        {comment.sentAt ? <span className="shrink-0 text-ui-sm text-foreground-subtlest">Sent</span> : null}
        {!resolved && !comment.sentAt && comment.anchor.kind !== "image" ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={sending}
            className="h-6 px-2 text-ui-xs"
            data-testid="review-comment-queue"
            onClick={() => onQueueSingle(comment.id)}
          >
            <SendIcon className="size-3" aria-hidden="true" />
            Queue for turn
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={resolved ? "Reopen comment" : "Resolve comment"}
          title={resolved ? "Reopen" : "Resolve"}
          data-testid="review-comment-toggle"
          onClick={() => void state.update(comment.id, { status: resolved ? "open" : "resolved" })}
        >
          {resolved ? <RotateCcwIcon className="size-3.5" aria-hidden="true" /> : <CheckIcon className="size-3.5" aria-hidden="true" />}
        </Button>
        {isReviewCommentReadOnly(comment) ? null : (
          <>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Edit comment" title="Edit" onClick={() => setEditing(true)}>
          <PencilIcon className="size-3.5" aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Delete comment"
          title="Delete"
          onClick={() => void state.remove(comment.id)}
        >
          <Trash2Icon className="size-3.5" aria-hidden="true" />
        </Button>
          </>
        )}
      </div>
      {quote ? (
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-hover px-2 py-1 font-mono text-ui-sm text-foreground-subtle">
          {quote}
        </pre>
      ) : null}
      {editing ? (
        <ReviewCommentForm
          initialBody={comment.body}
          saveLabel="Save"
          onCancel={() => setEditing(false)}
          onSave={async (body) => {
            const ok = await state.update(comment.id, { body });
            if (ok) setEditing(false);
            return ok;
          }}
        />
      ) : (
        <p className={`whitespace-pre-wrap break-words text-ui-base ${resolved ? "text-foreground-subtle line-through" : "text-foreground"}`}>
          {comment.body}
        </p>
      )}
    </li>
  );
}
