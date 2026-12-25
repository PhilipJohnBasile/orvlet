// Conflict state and per-file conflict loading for the Git pane (specs/merge-conflicts.md). The Host
// owns the files; these hooks only hold the last answer and reload it when the pane refreshes.
import { useCallback, useEffect, useRef, useState } from "react";
import type { GitConflictFile, GitConflictState } from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

interface ConflictScope {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** The operation in progress and the conflicted files; null until loaded or when there are none. */
export function useGitConflictState(
  scope: ConflictScope & { enabled: boolean; revision: number },
): GitConflictState | null {
  const { gitService } = useServices();
  const [state, setState] = useState<GitConflictState | null>(null);
  const { enabled, revision, workspaceIdentity, workspacePath } = scope;
  useEffect(() => {
    if (!enabled) {
      setState(null);
      return;
    }
    let cancelled = false;
    void gitService
      .getConflictState({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
      .then((next) => {
        if (!cancelled) setState(next.files.length > 0 ? next : null);
      })
      .catch((error: unknown) => {
        logger.warn("[GitPane] reading the conflict state failed", { error: String(error) });
        if (!cancelled) setState(null);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, gitService, revision, workspaceIdentity, workspacePath]);
  return state;
}

export type ConflictFileLoad =
  | { status: "loading" }
  | { status: "ready"; file: GitConflictFile }
  | { status: "error"; message: string };

/** One conflicted file, reloaded when the pane revision changes or after an action. */
export function useGitConflictFile(scope: ConflictScope & { path: string; revision: number }) {
  const { gitService } = useServices();
  const [load, setLoad] = useState<ConflictFileLoad>({ status: "loading" });
  const [nonce, setNonce] = useState(0);
  const generation = useRef(0);
  const { path, revision, workspaceIdentity, workspacePath } = scope;
  useEffect(() => {
    const current = ++generation.current;
    void gitService
      .getConflictFile({ workspacePath, path, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
      .then((file) => {
        if (generation.current === current) setLoad({ status: "ready", file });
      })
      .catch((error: unknown) => {
        if (generation.current === current) {
          setLoad({ status: "error", message: error instanceof Error ? error.message : String(error) });
        }
      });
  }, [gitService, nonce, path, revision, workspaceIdentity, workspacePath]);
  const reload = useCallback(() => setNonce((value) => value + 1), []);
  return { load, reload };
}
