import { useCallback, useEffect, useRef, useState } from "react";
import type { OrvletExtensionsListResult, OrvletExtensionsTestResult } from "@orvlet/shared";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { notifyExtensionModelProvidersChanged } from "@/hooks/useExtensionModelProviders.js";
import { invalidateDeferredDraftSessionForRuntimeChange } from "@/lib/orvletDraftSkillInvalidation.js";
import { logger } from "@/logger.js";

export interface WorkspaceExtensionsTarget {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}

/** One change of an extension's settings (specs/extensions.md, specs/extensions-model-providers.md). */
export interface WorkspaceExtensionChange {
  enabled?: boolean;
  allowToolInterception?: boolean;
  modelProviderGrant?: { id: string; allowed: boolean };
}

export interface WorkspaceExtensionsState {
  list: OrvletExtensionsListResult | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** Changes one extension's settings; returns an error message, or null when saved. */
  update: (id: string, change: WorkspaceExtensionChange) => Promise<string | null>;
  /** Runs one extension's offline tests (specs/extension-test-harness.md); never throws. */
  runTests: (id: string) => Promise<OrvletExtensionsTestResult>;
}

/**
 * Reads the extensions discovered for a workspace and changes their settings on the host that
 * runs the workspace (specs/extensions.md, "Settings → Extensions").
 */
export function useWorkspaceExtensions(target: WorkspaceExtensionsTarget): WorkspaceExtensionsState {
  const workspacePath = target.workspacePath?.trim() || undefined;
  const workspaceIdentity = target.workspaceIdentity?.trim() || undefined;
  const resolution = useWorkspaceServicesResolution(
    workspacePath ?? null,
    undefined,
    workspaceIdentity ?? null,
  );
  const agentService = resolution.services.orvletAgentService;
  const orvletSessionService = resolution.services.orvletSessionService;
  const remoteSessionId = resolution.remoteSessionId ?? undefined;
  const rpcReady = resolution.rpcReady;
  const [list, setList] = useState<OrvletExtensionsListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const versionRef = useRef(0);

  const workspaceTarget = useCallback(
    () => ({
      workspacePath: workspacePath!,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    }),
    [remoteSessionId, workspaceIdentity, workspacePath],
  );

  const refresh = useCallback(async () => {
    if (!workspacePath || !rpcReady) {
      setLoading(false);
      return;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    setLoading(true);
    try {
      const result = await agentService.listExtensions(workspaceTarget());
      if (versionRef.current !== version) return;
      setList(result);
      setError(null);
    } catch (cause) {
      if (versionRef.current !== version) return;
      logger.warn("[extensions] listing extensions failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      setError("Could not read the extensions for this project.");
    } finally {
      if (versionRef.current === version) setLoading(false);
    }
  }, [agentService, rpcReady, workspacePath, workspaceTarget]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const update = useCallback(
    async (id: string, change: WorkspaceExtensionChange) => {
      if (!workspacePath) return "Open a project first.";
      try {
        const result = await agentService.updateExtension({ ...workspaceTarget(), id, ...change });
        if (!result.ok) return result.message;
        // Extensions load when a task starts: rebuild the prewarmed new-task draft so the next
        // task sees the change (specs/extensions.md, "Settings → Extensions").
        await invalidateDeferredDraftSessionForRuntimeChange({
          logScope: "extensions",
          reason: "extension-settings",
          workspacePath,
          workspaceIdentity: workspaceIdentity ?? null,
          orvletSessionService,
        });
        await refresh();
        // Model pickers read the allowed extension model providers again.
        notifyExtensionModelProvidersChanged();
        return null;
      } catch (cause) {
        logger.warn("[extensions] saving extension settings failed", {
          error: cause instanceof Error ? cause.message : String(cause),
        });
        return "Could not save the extension settings.";
      }
    },
    [agentService, orvletSessionService, refresh, workspaceIdentity, workspacePath, workspaceTarget],
  );

  const runTests = useCallback(
    async (id: string): Promise<OrvletExtensionsTestResult> => {
      if (!workspacePath) return { ok: false, message: "Open a project first." };
      if (typeof agentService.testExtension !== "function") {
        return { ok: false, message: "This host cannot run extension tests." };
      }
      try {
        return await agentService.testExtension({ ...workspaceTarget(), id });
      } catch (cause) {
        logger.warn("[extensions] running extension tests failed", {
          error: cause instanceof Error ? cause.message : String(cause),
        });
        return { ok: false, message: "Could not run the extension's tests." };
      }
    },
    [agentService, workspacePath, workspaceTarget],
  );

  return { list, loading, error, refresh, update, runTests };
}
