// Element feedback (specs/element-feedback.md): the review dialog of "Create feedback task". Only
// current and moved comments can be checked; the comments are resolved again right before the task
// is created, and nothing is created when a checked one changed since the review.
import { useMemo, useState } from "react";
import { elementTargetLabel, type ElementCommentResolution } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog.js";
import type { ReviewCommentsState } from "@/hooks/useReviewComments.js";
import {
  ELEMENT_STATE_LABELS,
  buildElementFeedbackTaskMessage,
  changedSinceReview,
  describeElementFeedbackError,
  elementFeedbackCandidates,
} from "@/lib/elementFeedback.js";

export function FeedbackTaskDialog({
  path,
  comments,
  resolutions,
  onRefresh,
  onCancel,
  onCreate,
}: {
  path: string;
  comments: ReviewCommentsState["comments"];
  resolutions: readonly ElementCommentResolution[];
  onRefresh: () => Promise<ElementCommentResolution[]>;
  onCancel: () => void;
  /** Resolves to an error message, or null when the task was created. */
  onCreate: (message: string, ids: string[]) => Promise<string | null>;
}) {
  const candidates = useMemo(() => elementFeedbackCandidates(comments, resolutions, path), [comments, path, resolutions]);
  // Current and moved comments start checked; the user unchecks what to leave out.
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const selected = candidates.filter((entry) => entry.includable && !excluded.has(entry.comment.id));
  const message = buildElementFeedbackTaskMessage(selected);

  const create = async () => {
    if (creating || selected.length === 0) return;
    setCreating(true);
    setError(null);
    try {
      const ids = selected.map((entry) => entry.comment.id);
      const fresh = await onRefresh();
      const changed = changedSinceReview(ids, fresh);
      if (changed.length > 0) {
        setError(
          changed.length === 1
            ? "One chosen comment changed since you reviewed it. Nothing was created; review the list again."
            : `${changed.length} chosen comments changed since you reviewed them. Nothing was created; review the list again.`,
        );
        return;
      }
      // Build the message from the fresh resolutions, so it names the current locations.
      const freshCandidates = elementFeedbackCandidates(comments, fresh, path).filter((entry) => ids.includes(entry.comment.id));
      const failure = await onCreate(buildElementFeedbackTaskMessage(freshCandidates), ids);
      if (failure) setError(failure);
    } catch (cause) {
      setError(describeElementFeedbackError(cause, "The comments could not be checked. Nothing was created."));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (!open ? onCancel() : undefined)}>
      <DialogContent className="w-[min(640px,calc(100vw-2rem))] max-w-none" data-testid="element-feedback-task-dialog">
        <DialogTitle className="text-ui-lg font-medium text-foreground">Create a feedback task?</DialogTitle>
        <DialogDescription className="text-ui-base text-foreground-subtle">
          A new task starts with the message below. Only the checked comments are included. Changed or deleted comments must be
          re-anchored, resolved or deleted first.
        </DialogDescription>
        <ul className="max-h-56 space-y-1 overflow-y-auto">
          {candidates.map((entry) => {
            const id = `element-feedback-choose-${entry.comment.id}`;
            const state = entry.resolution ? ELEMENT_STATE_LABELS[entry.resolution.state] : "Checking…";
            return (
              <li
                key={entry.comment.id}
                className="flex items-start gap-2 text-ui-base"
                data-testid="element-feedback-task-item"
                data-includable={entry.includable ? "true" : "false"}
              >
                <Checkbox
                  id={id}
                  checked={entry.includable && !excluded.has(entry.comment.id)}
                  disabled={!entry.includable}
                  aria-label={`Include ${elementTargetLabel(entry.comment.anchor.target)}`}
                  onCheckedChange={(value) =>
                    setExcluded((current) => {
                      const next = new Set(current);
                      if (value === true) next.delete(entry.comment.id);
                      else next.add(entry.comment.id);
                      return next;
                    })
                  }
                />
                <label htmlFor={id} className="min-w-0 flex-1">
                  <span className="font-mono text-ui-sm text-foreground">{elementTargetLabel(entry.comment.anchor.target)}</span>
                  <span className="ml-2 text-ui-sm text-foreground-subtle">{state}</span>
                  <span className="block truncate text-foreground-subtle">{entry.comment.body}</span>
                </label>
              </li>
            );
          })}
        </ul>
        <pre
          className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-hover px-2 py-1 font-mono text-ui-sm text-foreground-subtle"
          data-testid="element-feedback-task-message"
        >
          {selected.length > 0 ? message : "Choose at least one comment."}
        </pre>
        {error ? (
          <p role="alert" className="text-ui-base text-destructive" data-testid="element-feedback-task-error">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="element-feedback-task-cancel" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={creating || selected.length === 0}
            aria-busy={creating || undefined}
            data-testid="element-feedback-task-confirm"
            onClick={() => void create()}
          >
            {selected.length === 1 ? "Create task with 1 comment" : `Create task with ${selected.length} comments`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
