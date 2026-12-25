// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Projects a determinate `[0, 1]` download progress ratio onto Electron's Dock / main window via
// `win.setProgressBar(ratio)` and clears with `-1` when idle or shutting down without disturbing
// unread badge counts or approval bounce policies (specs/native-desktop-edges.md).

export interface ProgressBarWindow {
  readonly id: number;
  isDestroyed(): boolean;
  setProgressBar(progress: number): void;
}

function safeSetWindowProgressBar(win: ProgressBarWindow, progress: number): void {
  if (win.isDestroyed()) return;
  try {
    win.setProgressBar(progress);
  } catch {
    // Window may tear down concurrently while updating Dock progress.
  }
}

export function createDockProgressBarProjector(options: {
  listWindows: () => readonly ProgressBarWindow[];
}) {
  let currentRatio: number | null = null;
  let projectedWindowId: number | null = null;

  const liveWindows = (): ProgressBarWindow[] =>
    options.listWindows().filter((candidate) => !candidate.isDestroyed());

  const clearWindowById = (windowId: number | null, windows: readonly ProgressBarWindow[]): void => {
    if (windowId === null) return;
    const match = windows.find((candidate) => candidate.id === windowId);
    if (match) safeSetWindowProgressBar(match, -1);
  };

  const apply = (ratio: number | null): void => {
    const normalized =
      typeof ratio === "number" && Number.isFinite(ratio)
        ? Math.min(1, Math.max(0, ratio))
        : null;
    const windows = liveWindows();

    if (normalized === null) {
      if (currentRatio !== null || projectedWindowId !== null) {
        if (projectedWindowId !== null) {
          clearWindowById(projectedWindowId, windows);
        } else {
          for (const win of windows) safeSetWindowProgressBar(win, -1);
        }
        currentRatio = null;
        projectedWindowId = null;
      }
      return;
    }

    const target =
      (projectedWindowId !== null
        ? windows.find((candidate) => candidate.id === projectedWindowId)
        : undefined) ??
      windows[0] ??
      null;

    if (!target) {
      currentRatio = normalized;
      projectedWindowId = null;
      return;
    }

    if (projectedWindowId !== null && projectedWindowId !== target.id) {
      clearWindowById(projectedWindowId, windows);
    }

    if (projectedWindowId === target.id && currentRatio === normalized) {
      return;
    }

    safeSetWindowProgressBar(target, normalized);
    projectedWindowId = target.id;
    currentRatio = normalized;
  };

  return {
    update(ratio: number | null): void {
      apply(ratio);
    },
    clear(): void {
      const windows = liveWindows();
      for (const win of windows) safeSetWindowProgressBar(win, -1);
      currentRatio = null;
      projectedWindowId = null;
    },
    onWindowCreated(): void {
      if (currentRatio !== null && projectedWindowId === null) {
        apply(currentRatio);
      }
    },
    onWindowClosed(windowId: number): void {
      if (projectedWindowId !== windowId) return;
      projectedWindowId = null;
      if (currentRatio !== null) {
        apply(currentRatio);
      }
    },
    currentProgress(): number | null {
      return currentRatio;
    },
  };
}
