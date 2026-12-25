// Recent file edits by agent tasks (ledger row 2563). The Local Host's activity ledger records the
// files an agent changed when its turn finishes (specs/activity-ledger.md); the sidebar combines that
// with the tasks that are working now to warn when two agents in one worktree touched the same file.
// Reads the local ledger only; nothing leaves this Mac.
import { useEffect, useState } from "react";
import { useBackgroundActivity, useDocumentVisible } from "@/hooks/useBackgroundActivity.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import {
  listLiveSessionsIndexes,
  observeAllSessionsIndexes,
  type LiveSessionsIndexScope,
} from "@/v4/sessionsIndexRegistry.js";

/** How far back an edit still counts as the agent's current work. */
export const RECENT_FILE_EDIT_WINDOW_MS = 30 * 60 * 1000;
/** Refresh interval while a local agent turn is running, so the overlap warning stays prompt. */
export const RUNNING_FILE_EDIT_REFRESH_MS = 10_000;

const ACTIVE_PHASES = new Set(["running", "prewarming"]);

type FileEditsByTaskId = Readonly<Record<string, readonly string[]>>;

/** True when any local task (the ledger is local-only) has a running or starting turn. */
export function isAnyLocalTaskRunning(
  scopes: readonly Pick<LiveSessionsIndexScope, "endpointKey" | "sessions">[],
): boolean {
  return scopes.some(
    (scope) =>
      !scope.endpointKey &&
      scope.sessions.some((session) => ACTIVE_PHASES.has(String(session.phase))),
  );
}

/**
 * The refresh interval for the recent-edits read, or null when it should not poll: hidden window or
 * paused background policy. 10 s while a local task runs, the background refresh interval otherwise.
 */
export function recentFileEditsRefreshMs(input: {
  visible: boolean;
  paused: boolean;
  backgroundRefreshMs: number | null;
  anyTaskRunning: boolean;
}): number | null {
  if (!input.visible || input.paused) return null;
  if (input.anyTaskRunning) return RUNNING_FILE_EDIT_REFRESH_MS;
  return input.backgroundRefreshMs;
}

/** Same tasks with the same paths in the same order. */
export function sameFileEdits(left: FileEditsByTaskId, right: FileEditsByTaskId): boolean {
  if (left === right) return true;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  for (const key of leftKeys) {
    const a = left[key];
    const b = right[key];
    if (!a || !b || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return false;
    }
  }
  return true;
}

function useAnyLocalTaskRunning(): boolean {
  const [running, setRunning] = useState(() => isAnyLocalTaskRunning(listLiveSessionsIndexes()));
  useEffect(() => {
    const update = () => setRunning(isAnyLocalTaskRunning(listLiveSessionsIndexes()));
    update();
    return observeAllSessionsIndexes(update);
  }, []);
  return running;
}

/**
 * Files each task changed recently, newest list per task. Empty when the ledger is unavailable
 * (an older Host or a remote workspace); the sidebar keeps working with task change summaries.
 * The returned object keeps its identity while the ledger result is unchanged.
 */
export function useRecentAgentFileEdits(enabled: boolean): FileEditsByTaskId {
  const service = useOptionalBaseWorkspaceServices()?.activityLedgerService ?? null;
  const [edits, setEdits] = useState<FileEditsByTaskId>({});
  const background = useBackgroundActivity();
  const visible = useDocumentVisible();
  const anyTaskRunning = useAnyLocalTaskRunning();
  const intervalMs = recentFileEditsRefreshMs({
    visible,
    paused: background.paused,
    backgroundRefreshMs: background.refreshMs,
    anyTaskRunning,
  });
  const available = enabled && Boolean(service?.listActivity);

  useEffect(() => {
    if (!available) setEdits((current) => (Object.keys(current).length === 0 ? current : {}));
  }, [available]);

  useEffect(() => {
    if (!available || !service?.listActivity || intervalMs === null) return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const result = await service.listActivity?.({
          kind: "file",
          since: Date.now() - RECENT_FILE_EDIT_WINDOW_MS,
          limit: 500,
        });
        if (cancelled || !result) return;
        const next: Record<string, string[]> = {};
        for (const entry of result.entries) {
          if (entry.kind !== "file" || !entry.taskId || !entry.subject) continue;
          const paths = next[entry.taskId] ?? (next[entry.taskId] = []);
          if (!paths.includes(entry.subject)) paths.push(entry.subject);
        }
        setEdits((current) => (sameFileEdits(current, next) ? current : next));
      } catch (error) {
        if (!cancelled) logger.warn("[worktree-agents] recent file edits unavailable", error);
      }
    };
    // Loads at once when polling (re)starts: on mount, when the window becomes visible again, and
    // when a task starts or stops running.
    void load();
    const timer = setInterval(() => void load(), intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [available, service, intervalMs]);

  return edits;
}
