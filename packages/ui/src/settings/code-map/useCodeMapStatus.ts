// Settings → Code map (specs/code-map.md): reads the Local Host's status of the active project's code
// map and follows its change events. The Host owns the index and jobs; this hook keeps only the last
// status it read.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CodeMapStatusView, CodeMapWorkspaceRef } from "@orvlet/shared";
import { useOptionalServices } from "@/hooks/useServices.js";

/** Progress events arrive at most every 250 ms per project; re-reading is coalesced to this. */
const RELOAD_DELAY_MS = 300;

export function codeMapErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // RPC errors can carry a "Error: " prefix from the remote side.
  return message.replace(/^Error:\s*/u, "");
}

export function useCodeMapStatus(workspace: CodeMapWorkspaceRef | null) {
  const service = useOptionalServices()?.codeMapService ?? null;
  const [status, setStatus] = useState<CodeMapStatusView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const epoch = useRef(0);
  const workspacePath = workspace?.workspacePath;
  const workspaceIdentity = workspace?.workspaceIdentity;

  const reload = useCallback(async () => {
    const current = ++epoch.current;
    if (!service || !workspacePath) {
      setStatus(null);
      return;
    }
    try {
      const next = await service.status({
        workspace: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
      });
      // A late answer for a previous project is dropped.
      if (current !== epoch.current) return;
      setStatus(next);
      setError(null);
    } catch (loadError) {
      if (current === epoch.current) setError(codeMapErrorText(loadError));
    }
  }, [service, workspaceIdentity, workspacePath]);

  useEffect(() => {
    void reload();
    if (!service) return undefined;
    const subscription = service.onDidChange(() => {
      if (timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        void reload();
      }, RELOAD_DELAY_MS);
    });
    return () => {
      subscription.dispose();
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [reload, service]);

  return { service, status, error, reload };
}
