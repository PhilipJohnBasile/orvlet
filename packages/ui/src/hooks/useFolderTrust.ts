import { useCallback, useEffect, useRef, useState } from "react";
import type { AppSettings } from "@orvlet/shared";
import type { FolderTrustDecision, FolderTrustView } from "@orvlet/shared/folder-trust";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import {
  captureStartupProjectKeys,
  collectExistingProjectKeys,
  getStartupProjectKeys,
} from "@/lib/folderTrustMigration.js";
import { logger } from "@/logger.js";

/** Window event sent after this window changed a folder trust decision. */
export const FOLDER_TRUST_CHANGED_EVENT = "orvlet:folder-trust-changed";

export interface FolderTrustTargetInput {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  remoteSessionId?: string | null;
  remoteTarget?: unknown;
}

export interface FolderTrustState {
  view: FolderTrustView | null;
  /** The host has no folder trust support (for example an older remote host). */
  unavailable: boolean;
  decide: (decision: FolderTrustDecision | null, source: "prompt" | "settings") => Promise<void>;
}

/**
 * Folder trust of one workspace, read from the host that runs its agent (specs/tool-approvals.md,
 * "Folder trust"). On a host that was never migrated it first records the projects this window
 * already knew at startup as trusted, so existing projects are never prompted.
 */
export function useFolderTrust(
  target: FolderTrustTargetInput,
  fallbackSettings?: AppSettings | null,
): FolderTrustState {
  const workspacePath = target.workspacePath?.trim() || undefined;
  const workspaceIdentity = target.workspaceIdentity?.trim() || undefined;
  const resolution = useWorkspaceServicesResolution(
    workspacePath ?? null,
    target.remoteSessionId ?? undefined,
    workspaceIdentity ?? null,
    target.remoteTarget,
  );
  const systemService = resolution.services.systemService;
  const rpcReady = resolution.rpcReady;
  const [view, setView] = useState<FolderTrustView | null>(null);
  const versionRef = useRef(0);
  const unavailable =
    typeof systemService.getFolderTrust !== "function" ||
    typeof systemService.setFolderTrust !== "function";

  const request = useCallback(
    () => ({
      ...(workspacePath ? { workspacePath } : {}),
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    }),
    [workspaceIdentity, workspacePath],
  );

  const refresh = useCallback(async () => {
    if (!rpcReady || !workspacePath || unavailable) {
      setView(null);
      return;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    try {
      let next = await systemService.getFolderTrust!(request());
      if (!next.migrated && !next.error) {
        // Never migrate before the projects known at startup are available: migrating with an
        // empty list would leave existing projects undecided.
        const existingKeys =
          getStartupProjectKeys() ??
          (fallbackSettings ? collectExistingProjectKeys(fallbackSettings) : null);
        if (existingKeys === null) {
          if (versionRef.current === version) setView(null);
          return;
        }
        captureStartupProjectKeys(fallbackSettings ?? null);
        next = await systemService.setFolderTrust!({ action: "migrate", existingKeys });
        next = await systemService.getFolderTrust!(request());
      }
      if (versionRef.current === version) setView(next);
    } catch (cause) {
      logger.warn("[folder-trust] reading folder trust failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      if (versionRef.current === version) setView(null);
    }
  }, [fallbackSettings, request, rpcReady, systemService, unavailable, workspacePath]);

  useEffect(() => {
    void refresh();
    const onChanged = () => void refresh();
    window.addEventListener(FOLDER_TRUST_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(FOLDER_TRUST_CHANGED_EVENT, onChanged);
  }, [refresh]);

  const decide = useCallback(
    async (decision: FolderTrustDecision | null, source: "prompt" | "settings") => {
      if (unavailable) throw new Error("This host cannot change folder trust.");
      const next = await systemService.setFolderTrust!({
        action: "decide",
        ...request(),
        decision,
        source,
      });
      setView(next);
      window.dispatchEvent(new Event(FOLDER_TRUST_CHANGED_EVENT));
    },
    [request, systemService, unavailable],
  );

  return { view, unavailable, decide };
}
