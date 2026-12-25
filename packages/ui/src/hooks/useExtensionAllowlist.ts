import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  evaluateExtensionAllowlist,
  type ExtensionAllowlist,
  type ExtensionAllowlistCandidate,
  type ExtensionAllowlistDecision,
  type ExtensionAllowlistPolicy,
  type ExtensionAllowlistView,
} from "@orvlet/shared";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/** Fired in this window after a save so every reader (MCP list, link sheet) re-reads the file. */
const ALLOWLIST_CHANGED_EVENT = "orvlet:extension-allowlist-changed";

export interface ExtensionAllowlistState {
  view: ExtensionAllowlistView | null;
  /** The host does not offer the allowlist (an older host or the web build). */
  unavailable: boolean;
  error: string | null;
  /** The same decision the Host and the agent enforce; allowed while the file is still loading. */
  evaluate: (candidate: ExtensionAllowlistCandidate) => ExtensionAllowlistDecision;
  save: (update: Omit<ExtensionAllowlist, "version">) => Promise<void>;
}

/**
 * Reads and writes the extension allowlist of this Mac's Host (specs/extension-allowlist.md). The
 * Host owns the file; this hook keeps only the last view it read.
 */
export function useExtensionAllowlist(): ExtensionAllowlistState {
  const systemService = useOptionalBaseWorkspaceServices()?.systemService ?? null;
  const [view, setView] = useState<ExtensionAllowlistView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const unavailable = typeof systemService?.getExtensionAllowlist !== "function";
  const versionRef = useRef(0);

  const refresh = useCallback(async () => {
    if (typeof systemService?.getExtensionAllowlist !== "function") return;
    const version = versionRef.current + 1;
    versionRef.current = version;
    try {
      const next = await systemService.getExtensionAllowlist();
      if (versionRef.current !== version) return;
      setView(next);
      setError(null);
    } catch (cause) {
      if (versionRef.current !== version) return;
      logger.warn("[extension-allowlist] reading the allowlist failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      setError("Could not read the extension allowlist.");
    }
  }, [systemService]);

  useEffect(() => {
    void refresh();
    const onChange = () => void refresh();
    window.addEventListener("focus", onChange);
    window.addEventListener(ALLOWLIST_CHANGED_EVENT, onChange);
    return () => {
      window.removeEventListener("focus", onChange);
      window.removeEventListener(ALLOWLIST_CHANGED_EVENT, onChange);
    };
  }, [refresh]);

  const policy = useMemo<ExtensionAllowlistPolicy | null>(() => {
    if (!view) return null;
    return view.error ? { state: "invalid", error: view.error } : { state: "ok", allowlist: view.allowlist };
  }, [view]);

  const evaluate = useCallback(
    (candidate: ExtensionAllowlistCandidate): ExtensionAllowlistDecision =>
      policy ? evaluateExtensionAllowlist(policy, candidate) : { allowed: true },
    [policy],
  );

  const save = useCallback(
    async (update: Omit<ExtensionAllowlist, "version">) => {
      if (typeof systemService?.setExtensionAllowlist !== "function") {
        throw new Error("This host cannot change the extension allowlist.");
      }
      versionRef.current += 1;
      const next = await systemService.setExtensionAllowlist(update);
      setView(next);
      setError(null);
      window.dispatchEvent(new CustomEvent(ALLOWLIST_CHANGED_EVENT));
    },
    [systemService],
  );

  return { view, unavailable, error, evaluate, save };
}
