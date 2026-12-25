// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Stacked / One file state of the Review pane (specs/review-and-diff.md). The pane keeps the viewed
// marks and expanded files; this hook only decides which files are listed and which one is read.
import { useCallback, useMemo, useState, type KeyboardEvent } from "react";
import {
  readReviewMode,
  reviewModeShortcut,
  shouldOfferOneFileHint,
  stepReviewFile,
  writeReviewMode,
  type ReviewMode,
} from "@/GitPane/reviewModes.js";
import { getBrowserStorage } from "@/GitPane/reviewState.js";

export function useReviewModeState<T extends { path: string }>(changes: readonly T[]) {
  const [mode, setModeState] = useState<ReviewMode>(() => readReviewMode(getBrowserStorage()));
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [hintDismissed, setHintDismissed] = useState(false);
  const paths = useMemo(() => changes.map((change) => change.path), [changes]);
  const activePath = selectedPath !== null && paths.includes(selectedPath) ? selectedPath : (paths[0] ?? null);
  const listChanges = useMemo(
    () => (mode === "one" ? changes.filter((change) => change.path === activePath) : changes),
    [activePath, changes, mode],
  );
  const setMode = useCallback((next: ReviewMode) => {
    setModeState(next);
    writeReviewMode(getBrowserStorage(), next);
  }, []);
  const step = useCallback(
    (delta: 1 | -1) => setSelectedPath(stepReviewFile(paths, activePath, delta)),
    [activePath, paths],
  );
  const onKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (mode !== "one") return;
      const action = reviewModeShortcut({ ...event, target: event.target as HTMLElement | null });
      if (!action) return;
      event.preventDefault();
      step(action === "next" ? 1 : -1);
    },
    [mode, step],
  );
  return {
    mode,
    setMode,
    activePath,
    listChanges,
    select: setSelectedPath,
    step,
    onKeyDown,
    position: activePath === null ? 0 : paths.indexOf(activePath) + 1,
    showManyFilesHint: shouldOfferOneFileHint(paths.length, mode, hintDismissed),
    dismissHint: () => setHintDismissed(true),
  };
}
