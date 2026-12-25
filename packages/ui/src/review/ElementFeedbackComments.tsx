// Element feedback (specs/element-feedback.md): the element comments of one file with their state
// against the file as it is now, Edit, Resolve, Delete and the reviewed Re-anchor.
import { useId, useRef, useState } from "react";
import { CheckIcon, LocateFixedIcon, PencilIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { elementTargetContent, elementTargetLabel, type ElementCommentResolution } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import type { ReviewCommentsState } from "@/hooks/useReviewComments.js";
import { ELEMENT_STATE_LABELS, type ElementComment } from "@/lib/elementFeedback.js";
import { ReviewCommentForm } from "@/review/ReviewCommentForm.js";

export function ElementCommentList({
  comments,
  resolutionById,
  state,
}: {
  comments: readonly ElementComment[];
  resolutionById: Map<string, ElementCommentResolution>;
  state: ReviewCommentsState;
}) {
  if (comments.length === 0) {
    return <p className="text-ui-base text-foreground-subtle">No element comments on this file yet. Choose an element below.</p>;
  }
  const headingId = useId();
  const open = comments.filter((comment) => comment.status === "open").length;
  return (
    <section className="space-y-2" aria-labelledby={headingId} data-testid="element-comments">
      <h3 id={headingId} className="text-ui-sm font-medium text-foreground-subtle">
        {`Element comments (${comments.length}, ${open} open)`}
      </h3>
      <ul className="space-y-2">
        {comments.map((comment) => (
          <ElementCommentRow key={comment.id} comment={comment} resolution={resolutionById.get(comment.id) ?? null} state={state} />
        ))}
      </ul>
    </section>
  );
}

function ElementCommentRow({
  comment,
  resolution,
  state,
}: {
  comment: ElementComment;
  resolution: ElementCommentResolution | null;
  state: ReviewCommentsState;
}) {
  const [editing, setEditing] = useState(false);
  const editButton = useRef<HTMLButtonElement | null>(null);
  const stopEditing = () => {
    setEditing(false);
    requestAnimationFrame(() => editButton.current?.focus());
  };
  const resolved = comment.status === "resolved";
  const label =
    resolution?.state === "moved" && resolution.location ? elementTargetLabel(resolution.location) : elementTargetLabel(comment.anchor.target);
  const canReanchor = resolution && (resolution.state === "moved" || resolution.state === "stale") && resolution.location;
  return (
    <li
      aria-label={`${label}, ${resolution ? ELEMENT_STATE_LABELS[resolution.state] : "checking"}${resolved ? ", resolved" : ""}`}
      className="space-y-1.5 rounded-lg border border-border bg-card px-3 py-2"
      data-testid="element-comment"
      data-element-label={label}
      data-element-state={resolution?.state ?? "unknown"}
      data-review-comment-status={comment.status}
    >
      <p className="break-words font-mono text-ui-sm text-foreground" data-testid="element-comment-label">
        {label}
      </p>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span
          className={`mr-auto shrink-0 rounded-full px-2 py-0.5 text-ui-xs font-medium ${
            resolution?.state === "deleted" || resolution?.state === "stale" ? "bg-destructive/10 text-destructive" : "bg-surface-hover text-foreground-subtle"
          }`}
          data-testid="element-comment-state"
          role="status"
        >
          {resolution ? ELEMENT_STATE_LABELS[resolution.state] : "Checking…"}
        </span>
        {comment.sentAt ? <span className="shrink-0 text-ui-sm text-foreground-subtlest">Sent</span> : null}
        {canReanchor ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="element-comment-reanchor"
            title="Point this comment at the element as it is now"
            onClick={() => void state.reanchor(comment.id)}
          >
            <LocateFixedIcon className="size-3.5" aria-hidden="true" /> Re-anchor to current
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={resolved ? "Reopen comment" : "Resolve comment"}
          title={resolved ? "Reopen" : "Resolve"}
          data-testid="element-comment-toggle"
          onClick={() => void state.update(comment.id, { status: resolved ? "open" : "resolved" })}
        >
          {resolved ? <RotateCcwIcon className="size-3.5" aria-hidden="true" /> : <CheckIcon className="size-3.5" aria-hidden="true" />}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          ref={editButton}
          aria-label="Edit comment"
          title="Edit"
          data-testid="element-comment-edit"
          onClick={() => setEditing(true)}
        >
          <PencilIcon className="size-3.5" aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Delete comment"
          title="Delete"
          data-testid="element-comment-delete"
          onClick={() => void state.remove(comment.id)}
        >
          <Trash2Icon className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      {resolution ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="element-comment-detail">
          {resolution.detail}
        </p>
      ) : null}
      {elementTargetContent(comment.anchor.target) ? (
        <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-hover px-2 py-1 font-mono text-ui-sm text-foreground-subtle">
          {elementTargetContent(comment.anchor.target)}
        </pre>
      ) : null}
      {editing ? (
        <ReviewCommentForm
          initialBody={comment.body}
          saveLabel="Save"
          onCancel={stopEditing}
          onSave={async (body) => {
            const ok = await state.update(comment.id, { body });
            if (ok) stopEditing();
            return ok;
          }}
        />
      ) : (
        <p
          className={`whitespace-pre-wrap break-words text-ui-base ${resolved ? "text-foreground-subtle line-through" : "text-foreground"}`}
          data-testid="element-comment-body"
        >
          {comment.body}
        </p>
      )}
    </li>
  );
}

