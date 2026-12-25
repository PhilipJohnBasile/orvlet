// Default terminal location (specs/app-ui-refresh-2026-10.md §3, ledger row 1862): the one rule that
// decides whether the terminal shortcut and environment actions open the bottom panel or a
// right-panel (side pane) terminal tab.
import type { TerminalLocation } from "@orvlet/shared/appearance-preferences";

export type TerminalOpenTarget = "bottom-panel" | "right-panel";

function sameDirectory(left: string, right: string): boolean {
  const normalize = (value: string) => value.replace(/\\/gu, "/").replace(/\/+$/u, "");
  return normalize(left) === normalize(right);
}

/** The terminal shortcut: toggles the bottom panel, or opens a terminal tab in the right panel. */
export function resolveTerminalShortcutTarget(location: TerminalLocation): TerminalOpenTarget {
  return location === "right" ? "right-panel" : "bottom-panel";
}

/**
 * "Open a terminal here" requests (environment actions, background tasks). The bottom panel is bound
 * to the workspace root and runs a plain shell, so a request for another directory or for a
 * terminal handoff always opens a right-panel tab: no request is dropped or run in the wrong place.
 */
export function resolveTerminalOpenTarget(
  location: TerminalLocation,
  request: { cwd: string; workspacePath: string; handoffId?: string | undefined; region?: string | undefined },
): TerminalOpenTarget {
  if (location !== "bottom") return "right-panel";
  if (request.handoffId || request.region === "lower") return "right-panel";
  return sameDirectory(request.cwd, request.workspacePath) ? "bottom-panel" : "right-panel";
}
