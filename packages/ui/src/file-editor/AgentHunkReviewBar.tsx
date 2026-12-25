// The status row of the per-change review of agent edits (specs/editor-agent-hunk-review.md): how
// many agent changes are pending, Undo and Done, and the choice after an outside change on disk.
import { RotateCcwIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import type { AgentHunkReviewController } from "./useAgentHunkReview.js";

export function AgentHunkReviewBar({ review }: { review: AgentHunkReviewController }) {
  if (!review.active) return null;
  if (review.external) {
    return (
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-surface px-3 py-2" role="alert" data-testid="agent-hunk-external">
        <p className="text-ui-base text-foreground">This file changed on disk outside the agent's edits, so the change controls were removed.</p>
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="outline" disabled={review.busy} onClick={review.reloadFromDisk} data-testid="agent-hunk-reload">
            Reload from disk
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={review.busy || review.dirty} onClick={() => void review.keepAgentVersion()} data-testid="agent-hunk-keep-agent">
            Keep agent version
          </Button>
        </div>
      </div>
    );
  }
  const count = review.hunks.length;
  return (
    <div className="flex shrink-0 items-center gap-1.5 border-b border-border bg-surface px-3 py-1.5" data-testid="agent-hunk-bar">
      <span role="status" aria-live="polite" className="min-w-0 flex-1 truncate text-ui-sm text-foreground" data-testid="agent-hunk-count">
        {review.dirty
          ? "Save or revert your changes to review the agent's edits."
          : count === 0
            ? "All agent changes reviewed."
            : `${count} agent ${count === 1 ? "change" : "changes"} to review`}
      </span>
      <Button type="button" size="sm" variant="ghost" disabled={!review.canUndo || review.busy || review.dirty} onClick={() => void review.undo()} data-testid="agent-hunk-undo">
        <RotateCcwIcon />
        Undo
      </Button>
      <Button type="button" size="sm" variant="outline" onClick={review.done} data-testid="agent-hunk-done" title="Stop reviewing; the file stays as it is">
        Done
      </Button>
    </div>
  );
}
