// pane ↔ session local binding persistence (per-pane connected layout, local UI state).
// Motivation: the old hook useTaskRestore (has been removed)
// Restore the selected task; after the v4 renderer update, zustand choice mode is reset to zero, and without persistence the update will move the user to
// Restored the draft pane, output session "disappeared". The CLI/host process keeps running while the renderer is updated.
// Restoring the selected pane resubscribes and can fetch snapshot + continuation.
// Only the same renderer reload recovers the first workspace; an app cold start and workspace-only
// The entry keeps the draft and does not consume the session left by the last run and its attachments.
import { useEffect, useRef } from "react";
import { isRendererReloadNavigation } from "@/lib/rendererNavigation.js";

const STORAGE_PREFIX = "orvlet-v4-last-session:v1:";

function storageKey(workspaceKey: string): string {
  return `${STORAGE_PREFIX}${workspaceKey}`;
}

function readPersistedPaneSession(workspaceKey: string): string | null {
  try {
    return localStorage.getItem(storageKey(workspaceKey));
  } catch {
    return null;
  }
}

function persistPaneSession(workspaceKey: string, sessionId: string | null): void {
  try {
    if (sessionId) {
      localStorage.setItem(storageKey(workspaceKey), sessionId);
    } else {
      localStorage.removeItem(storageKey(workspaceKey));
    }
  } catch {
    // none storage The Environment (Test)/Hidden) Silent downgrade: Updated recovery is unavailable, but does not affect the normal session.
  }
}

interface UsePaneSessionPersistenceParams {
  workspaceKey: string;
  activeSessionId: string | null;
  /** startDraft The user’s intention is generated; more than 0 when null The draft is not to be restored. */
  draftFocusVersion: number;
  /** The Phone /remote not consumed desktop pane Local recovery. */
  enabled?: boolean;
  /** Recovery entrance: The same choice path with the user click task list, ensuring side effects (readed cleansing, etc.) are consistent. */
  selectSession: (sessionId: string) => void;
}

function shouldRestorePersistedPaneSession(params: {
  activeSessionId: string | null;
  draftFocusVersion: number;
  enabled: boolean;
  rendererReload: boolean;
}): boolean {
  return (
    params.enabled &&
    params.rendererReload &&
    params.activeSessionId === null &&
    params.draftFocusVersion === 0
  );
}

/**
 * Recover the last connection session; Follow the selection of writing/to clean.
 * Only in each workspaceKey recovered once when first charged — user
 * returns draft (the new task)
 * A selection change that clears the persistence and is not pulled back to old session.
 */
export function usePaneSessionPersistence({
  workspaceKey,
  activeSessionId,
  draftFocusVersion,
  enabled = true,
  selectSession,
}: UsePaneSessionPersistenceParams): void {
  const restoredKeysRef = useRef<Set<string>>(new Set());
  // only reload The first after workspace Can be consumed before renewal pane Connect; then open the other
  // workspace Still is workspace-only The entrance must enter the draft and cannot be recovered by one by another session.
  const rendererReloadRestoreAvailableRef = useRef(isRendererReloadNavigation());
  const pendingRestoreRef = useRef<{
    workspaceKey: string;
    sessionId: string;
  } | null>(null);
  const selectSessionRef = useRef(selectSession);
  selectSessionRef.current = selectSession;

  useEffect(() => {
    if (!enabled) return;
    if (restoredKeysRef.current.has(workspaceKey)) return;
    restoredKeysRef.current.add(workspaceKey);
    const rendererReload = rendererReloadRestoreAvailableRef.current;
    rendererReloadRestoreAvailableRef.current = false;
    if (
      !shouldRestorePersistedPaneSession({
        activeSessionId,
        draftFocusVersion,
        enabled,
        rendererReload,
      })
    ) {
      // Cold start and workspace-only The entrance must be a draft last-session
      // Even from the last time app Not running, not re-writing at this time activeTaskId.
      if (activeSessionId === null) {
        persistPaneSession(workspaceKey, null);
      }
      return;
    }
    const stored = readPersistedPaneSession(workspaceKey);
    if (stored) {
      pendingRestoreRef.current = { workspaceKey, sessionId: stored };
      selectSessionRef.current(stored);
    }
    // activeSessionId/draftFocusVersion Unintentionally not adding: recovery only looks workspace The first moment to be charged,
    // After the apparent new construction and choice changes go down to the sustainability effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, workspaceKey]);

  useEffect(() => {
    if (!enabled) return;
    // Do not start before the restore is complete null Write in (will cover the value to be restored).
    if (!restoredKeysRef.current.has(workspaceKey)) return;
    const pendingRestore = pendingRestoreRef.current;
    if (pendingRestore?.workspaceKey === workspaceKey) {
      if (activeSessionId === null) {
        return;
      }
      // Recovery effect And persistence effect belong to the same time commit, The last package is still possible
      // Read before recovery null. Once the selection mode is actually filled back again allowing to write, avoid first deleting it reload Restore the key.
      pendingRestoreRef.current = null;
    }
    persistPaneSession(workspaceKey, activeSessionId);
  }, [activeSessionId, enabled, workspaceKey]);
}
