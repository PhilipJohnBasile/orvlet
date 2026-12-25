import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ConfigInheritanceSnapshot,
  ConfigInheritanceUpdate,
} from "@orvlet/shared/config-inheritance";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface ConfigInheritanceTargetInput {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}

export type ConfigInheritanceLoadState =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "error"; message: string }
  | { kind: "ready"; snapshot: ConfigInheritanceSnapshot };

export interface ConfigInheritanceState {
  state: ConfigInheritanceLoadState;
  /** True while a rescan or an update is running. */
  busy: boolean;
  rescan: () => Promise<void>;
  /** Applies one change; rejects with the Host's message so the caller can show it. */
  update: (update: ConfigInheritanceUpdate) => Promise<void>;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Inherited config of one workspace, read from the Host that holds its files
 * (specs/config-inheritance.md). A remote project resolves to its remote Host's service.
 */
export function useConfigInheritance(target: ConfigInheritanceTargetInput): ConfigInheritanceState {
  const workspacePath = target.workspacePath?.trim() || undefined;
  const workspaceIdentity = target.workspaceIdentity?.trim() || undefined;
  const resolution = useWorkspaceServicesResolution(workspacePath ?? null, undefined, workspaceIdentity ?? null);
  const service = resolution.services.configInheritanceService;
  const rpcReady = resolution.rpcReady;
  const [state, setState] = useState<ConfigInheritanceLoadState>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const versionRef = useRef(0);

  const requestTarget = useCallback(
    () => ({
      workspacePath: workspacePath ?? "",
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    }),
    [workspaceIdentity, workspacePath],
  );

  const rescan = useCallback(async () => {
    if (!workspacePath) return;
    if (!service || typeof service.getWorkspaceInheritance !== "function") {
      setState({ kind: "unavailable" });
      return;
    }
    if (!rpcReady) {
      setState({ kind: "loading" });
      return;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    setBusy(true);
    try {
      const snapshot = await service.getWorkspaceInheritance(requestTarget());
      if (versionRef.current === version) setState({ kind: "ready", snapshot });
    } catch (cause) {
      logger.warn("[config-inheritance] reading inherited config failed", { error: errorMessage(cause) });
      if (versionRef.current === version) setState({ kind: "error", message: errorMessage(cause) });
    } finally {
      if (versionRef.current === version) setBusy(false);
    }
  }, [requestTarget, rpcReady, service, workspacePath]);

  useEffect(() => {
    void rescan();
  }, [rescan]);

  const update = useCallback(
    async (change: ConfigInheritanceUpdate) => {
      if (!service || typeof service.updateWorkspaceInheritance !== "function") {
        throw new Error("This project's host cannot change inherited configuration.");
      }
      const version = versionRef.current + 1;
      versionRef.current = version;
      setBusy(true);
      try {
        const snapshot = await service.updateWorkspaceInheritance({ target: requestTarget(), update: change });
        if (versionRef.current === version) setState({ kind: "ready", snapshot });
      } finally {
        if (versionRef.current === version) setBusy(false);
      }
    },
    [requestTarget, service],
  );

  return { state, busy, rescan, update };
}
