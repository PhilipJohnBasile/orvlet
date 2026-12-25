// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Stacked / One file switch with Prev / Next, and the many-files hint (specs/review-and-diff.md).
import { Button } from "@/components/ui/button.js";
import type { ReviewMode } from "@/GitPane/reviewModes.js";

export function GitPaneReviewModeBar({
  mode,
  onModeChange,
  position,
  total,
  onStep,
  showManyFilesHint,
  onDismissHint,
}: {
  mode: ReviewMode;
  onModeChange: (mode: ReviewMode) => void;
  /** 1-based position of the file being read in One file mode. */
  position: number;
  total: number;
  onStep: (delta: 1 | -1) => void;
  showManyFilesHint: boolean;
  onDismissHint: () => void;
}) {
  return (
    <div className="shrink-0 border-b border-border" data-testid="review-mode-bar">
      <div className="flex flex-wrap items-center gap-2 px-3 py-1">
        <div role="group" aria-label="Review mode" className="flex items-center rounded-md border border-border p-0.5">
          {(["stacked", "one"] as const).map((value) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={mode === value ? "secondary" : "ghost"}
              aria-pressed={mode === value}
              className="h-6 px-2"
              data-testid={`review-mode-${value}`}
              onClick={() => onModeChange(value)}
            >
              {value === "stacked" ? "Stacked" : "One file"}
            </Button>
          ))}
        </div>
        {mode === "one" ? (
          <>
            <Button type="button" size="sm" variant="ghost" className="h-6 px-2" title="Previous file (N, Alt+Up)" onClick={() => onStep(-1)}>
              Prev
            </Button>
            <span className="text-ui-sm text-foreground-subtle" data-testid="review-mode-position">{`${position} of ${total}`}</span>
            <Button type="button" size="sm" variant="ghost" className="h-6 px-2" title="Next file (n, Alt+Down)" onClick={() => onStep(1)}>
              Next
            </Button>
          </>
        ) : null}
      </div>
      {showManyFilesHint ? (
        <div className="flex items-center gap-2 px-3 py-1 text-ui-sm text-foreground-subtle" data-testid="review-many-files-hint">
          <span className="min-w-0 flex-1">{`This review has ${total} files. One file view shows one at a time.`}</span>
          <Button type="button" size="sm" variant="outline" className="h-6 px-2" onClick={() => onModeChange("one")}>
            One file view
          </Button>
          <Button type="button" size="sm" variant="ghost" className="h-6 px-2" onClick={onDismissHint}>
            Dismiss
          </Button>
        </div>
      ) : null}
    </div>
  );
}
