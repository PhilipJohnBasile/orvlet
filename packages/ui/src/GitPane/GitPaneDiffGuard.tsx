// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The notice in place of a large diff (specs/review-and-diff.md, "Large-diff guards").
import { useState } from "react";
import type { GitDiffResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { GitPaneMarkdownDiffBar, useMarkdownDiffState } from "@/GitPane/GitPaneMarkdownDiff.js";
import { classifyReviewFile, type ReviewFileGuard } from "@/GitPane/reviewModes.js";

/** Whether a file's diff is held back, and the way past it. */
export function useDiffGuard(file: { path: string; added: number; removed: number }) {
  const [released, setReleased] = useState(false);
  const guard: ReviewFileGuard = released ? "none" : classifyReviewFile(file);
  return { guard, release: () => setReleased(true) };
}

export function GitPaneDiffGuard({
  guard,
  lines,
  onRelease,
  onOpenAsTab,
}: {
  guard: Exclude<ReviewFileGuard, "none">;
  lines: number;
  onRelease: () => void;
  onOpenAsTab?: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-ui-sm text-foreground-subtle" data-testid="review-diff-guard" data-guard={guard}>
      <span className="min-w-0 flex-1">
        {guard === "tooExpensive"
          ? `This diff changes ${lines} lines, too expensive to show automatically.`
          : `This diff is collapsed: ${lines} changed lines, or a lock or generated file.`}
      </span>
      <Button type="button" size="sm" variant="outline" className="h-6 px-2" onClick={onRelease}>
        {guard === "tooExpensive" ? "Show anyway" : "Expand"}
      </Button>
      {onOpenAsTab ? (
        <Button type="button" size="sm" variant="ghost" className="h-6 px-2" onClick={onOpenAsTab}>
          Open as tab
        </Button>
      ) : null}
    </div>
  );
}

/** Everything a change card adds around its text diff: the rendered Markdown toggle and the large-diff guard. */
export function useCardDiffExtras(change: { path: string; added: number; removed: number }, diff: GitDiffResult | null) {
  const markdown = useMarkdownDiffState(change.path, diff);
  const guard = useDiffGuard(change);
  return { markdown, guard, hideTextDiff: markdown.rendered || guard.guard !== "none" };
}

export function GitPaneCardExtras({
  extras,
  change,
  onOpenAsTab,
}: {
  extras: ReturnType<typeof useCardDiffExtras>;
  change: { added: number; removed: number };
  onOpenAsTab?: () => void;
}) {
  return (
    <>
      {extras.markdown.available ? <GitPaneMarkdownDiffBar state={extras.markdown} /> : null}
      {extras.guard.guard !== "none" ? (
        <GitPaneDiffGuard
          guard={extras.guard.guard}
          lines={change.added + change.removed}
          onRelease={extras.guard.release}
          {...(onOpenAsTab ? { onOpenAsTab } : {})}
        />
      ) : null}
    </>
  );
}
