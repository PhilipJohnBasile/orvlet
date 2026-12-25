import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserAgentPermissions, BrowserAgentPermissionsView } from "@orvlet/shared/browser-agent-permissions";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface BrowserAgentPermissionsState {
  view: BrowserAgentPermissionsView | null;
  /** The host does not offer the agent's browser permissions (for example an older host). */
  unavailable: boolean;
  error: string | null;
  save: (next: BrowserAgentPermissions) => Promise<void>;
}

/** Reads and writes the agent's browser permissions on this Mac (specs/browser-use.md) through the system service. */
export function useBrowserAgentPermissions(): BrowserAgentPermissionsState {
  const { systemService } = useBaseWorkspaceServices();
  const [view, setView] = useState<BrowserAgentPermissionsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const unavailable = typeof systemService.getBrowserAgentPermissions !== "function";
  const versionRef = useRef(0);

  const refresh = useCallback(async () => {
    if (typeof systemService.getBrowserAgentPermissions !== "function") return;
    const version = versionRef.current + 1;
    versionRef.current = version;
    try {
      const next = await systemService.getBrowserAgentPermissions();
      if (versionRef.current !== version) return;
      setView(next);
      setError(null);
    } catch (cause) {
      if (versionRef.current !== version) return;
      logger.warn("[browser-agent-permissions] reading settings failed", { error: cause instanceof Error ? cause.message : String(cause) });
      setError("Could not read the browser permissions.");
    }
  }, [systemService]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  const save = useCallback(
    async (next: BrowserAgentPermissions) => {
      if (typeof systemService.setBrowserAgentPermissions !== "function") {
        throw new Error("This host cannot change the browser permissions.");
      }
      versionRef.current += 1;
      setView(await systemService.setBrowserAgentPermissions(next));
      setError(null);
    },
    [systemService],
  );

  return { view, unavailable, error, save };
}
