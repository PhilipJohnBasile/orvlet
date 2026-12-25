import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { TID_TEMPORARY_CHAT_BANNER } from "@orvlet/shared";
import { markStartupPhase } from "@/lib/startupTrace.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import {
  STARTUP_SHELL_SELECTORS,
  captureStartupShellSnapshot,
} from "@/lib/startupShellCapture.js";
import {
  shouldRevealLiveShell,
  writeStartupShellSnapshot,
} from "@/lib/startupShellSnapshot.js";
import { scheduleWebKitSafeIdle } from "@/lib/rafStreamBatcher.js";
export { getInitialStartupShellSnapshot } from "@/root/startupShellInitialSnapshot.js";

/**
 * Keeps the cached shell over the live shell until the live shell shows the same content (see
 * shouldRevealLiveShell), then removes it in one frame. Returns whether the overlay is still shown.
 */
export function useStartupShellReveal({
  enabled,
  blocked,
  hasWorkspaceSurface,
}: {
  enabled: boolean;
  blocked: boolean;
  hasWorkspaceSurface: boolean;
}): boolean {
  const [revealed, setRevealed] = useState(!enabled);

  useEffect(() => {
    if (revealed || blocked) return;
    markStartupPhase("liveShellCommit");
    const startedAt = performance.now();
    let frame = 0;
    const check = () => {
      const observation = {
        elapsedMs: performance.now() - startedAt,
        composerMounted: Boolean(document.querySelector(STARTUP_SHELL_SELECTORS.composerInput)),
        workspaceSurfaceAbsent: !hasWorkspaceSurface,
        sidebarLoading: Boolean(
          document.querySelector(`${STARTUP_SHELL_SELECTORS.sidebar} svg[role="status"]`),
        ),
      };
      if (shouldRevealLiveShell(observation)) {
        // Commit the removal in this frame; queued live-shell work must not keep the overlay up.
        flushSync(() => setRevealed(true));
        markStartupPhase("liveShellRevealed");
        return;
      }
      frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    return () => cancelAnimationFrame(frame);
  }, [blocked, hasWorkspaceSurface, revealed]);

  return !revealed;
}

const FIRST_CAPTURE_DELAY_MS = 2_000;
const CAPTURE_INTERVAL_MS = 15_000;

/**
 * Records the visible shell for the next start: shortly after the live shell is shown, periodically while
 * the window is visible, and when the page is hidden or unloaded. Unchanged snapshots are not rewritten.
 */
export function useStartupShellSnapshotCapture(enabled: boolean): void {
  useEffect(() => {
    // A task window (specs/desktop-windows.md) must not replace the main window's cached shell.
    if (!enabled || isTaskWindow()) return;
    let lastWritten = "";
    const capture = () => {
      try {
        // A visible temporary chat's title must not be cached for the next start (specs/temporary-chat.md).
        if (document.querySelector(`[data-testid="${TID_TEMPORARY_CHAT_BANNER}"]`)) return;
        const snapshot = captureStartupShellSnapshot(document);
        if (!snapshot) return;
        const { savedAt: _savedAt, ...comparable } = snapshot;
        const key = JSON.stringify(comparable);
        if (key === lastWritten) return;
        lastWritten = key;
        writeStartupShellSnapshot(snapshot);
      } catch {
        // A failed capture only means the next start uses an older snapshot or the skeleton.
      }
    };
    let cancelIdle: (() => void) | null = null;
    const idle = (callback: () => void) => {
      cancelIdle?.();
      cancelIdle = scheduleWebKitSafeIdle(callback, 2_000);
    };
    const firstTimer = setTimeout(() => idle(capture), FIRST_CAPTURE_DELAY_MS);
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") idle(capture);
    }, CAPTURE_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") capture();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("beforeunload", capture);
    return () => {
      cancelIdle?.();
      clearTimeout(firstTimer);
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("beforeunload", capture);
    };
  }, [enabled]);
}
