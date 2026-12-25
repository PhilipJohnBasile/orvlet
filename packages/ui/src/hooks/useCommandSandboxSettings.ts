import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CommandSandboxPolicy,
  CommandSandboxSettingsView,
  PermissionProfile,
} from "@orvlet/shared/command-sandbox";
import { CREDENTIAL_BROKER_CREDENTIAL_PREFIX } from "@orvlet/shared/credential-broker";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/** Window event sent after this window changed the command sandbox settings. */
export const COMMAND_SANDBOX_CHANGED_EVENT = "orvlet:command-sandbox-changed";

export interface CommandSandboxSettingsTarget {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}

export interface CommandSandboxSettingsState {
  view: CommandSandboxSettingsView | null;
  loading: boolean;
  /** The host does not offer command sandbox settings (for example an older remote host). */
  unavailable: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  saveProjectPolicy: (policy: CommandSandboxPolicy | null) => Promise<void>;
  /** Turns the private-state guard off (true) or back on (false) for this project only. */
  saveProjectPrivateStateGuardOptOut: (optOut: boolean) => Promise<void>;
  saveDefaultPolicy: (policy: CommandSandboxPolicy | null) => Promise<void>;
  /** Saves (or with null deletes) a user permission profile (specs/permission-profiles.md). */
  saveProfile: (id: string, profile: PermissionProfile | null) => Promise<void>;
  /**
   * Stores (or with null removes) a credential broker's secret on the host that runs the agent
   * (specs/credential-broker.md). The renderer can store it but never read it back.
   */
  saveBrokerSecret: (name: string, secret: string | null) => Promise<void>;
}

/**
 * Reads and writes the command sandbox settings on the host that runs the agent for this
 * workspace (specs/command-sandbox.md), through the workspace-scoped system service.
 */
export function useCommandSandboxSettings(
  target: CommandSandboxSettingsTarget,
): CommandSandboxSettingsState {
  const workspacePath = target.workspacePath?.trim() || undefined;
  const workspaceIdentity = target.workspaceIdentity?.trim() || undefined;
  const resolution = useWorkspaceServicesResolution(
    workspacePath ?? null,
    undefined,
    workspaceIdentity ?? null,
  );
  const systemService = resolution.services.systemService;
  const rpcReady = resolution.rpcReady;
  const [view, setView] = useState<CommandSandboxSettingsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const unavailable = typeof systemService.getCommandSandboxSettings !== "function";
  const versionRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!rpcReady || typeof systemService.getCommandSandboxSettings !== "function") {
      setLoading(false);
      return;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    try {
      const next = await systemService.getCommandSandboxSettings({
        ...(workspacePath ? { workspacePath } : {}),
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      if (versionRef.current !== version) return;
      setView(next);
      setError(null);
    } catch (cause) {
      if (versionRef.current !== version) return;
      logger.warn("[command-sandbox] reading settings failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      setError("Could not read the command sandbox settings.");
    } finally {
      if (versionRef.current === version) setLoading(false);
    }
  }, [rpcReady, systemService, workspaceIdentity, workspacePath]);

  useEffect(() => {
    void refresh();
    const onChanged = () => void refresh();
    window.addEventListener(COMMAND_SANDBOX_CHANGED_EVENT, onChanged);
    window.addEventListener("focus", onChanged);
    return () => {
      window.removeEventListener(COMMAND_SANDBOX_CHANGED_EVENT, onChanged);
      window.removeEventListener("focus", onChanged);
    };
  }, [refresh]);

  const save = useCallback(
    async (
      update:
        | { scope: "default"; policy: CommandSandboxPolicy | null }
        | { scope: "project"; policy: CommandSandboxPolicy | null }
        | { scope: "privateStateGuard"; optOut: boolean },
    ) => {
      if (typeof systemService.setCommandSandboxSettings !== "function") {
        throw new Error("This host cannot change command sandbox settings.");
      }
      const next = await systemService.setCommandSandboxSettings(
        update.scope === "default"
          ? { scope: "default", policy: update.policy }
          : update.scope === "privateStateGuard"
            ? {
                scope: "privateStateGuard",
                optOut: update.optOut,
                ...(workspacePath ? { workspacePath } : {}),
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
              }
            : {
                scope: "project",
                policy: update.policy,
                ...(workspacePath ? { workspacePath } : {}),
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
              },
      );
      setView(next);
      setError(null);
      window.dispatchEvent(new Event(COMMAND_SANDBOX_CHANGED_EVENT));
    },
    [systemService, workspaceIdentity, workspacePath],
  );

  const saveProjectPolicy = useCallback(
    (policy: CommandSandboxPolicy | null) => save({ scope: "project", policy }),
    [save],
  );
  const saveProjectPrivateStateGuardOptOut = useCallback(
    (optOut: boolean) => save({ scope: "privateStateGuard", optOut }),
    [save],
  );
  const saveDefaultPolicy = useCallback(
    (policy: CommandSandboxPolicy | null) => save({ scope: "default", policy }),
    [save],
  );

  const saveProfile = useCallback(
    async (id: string, profile: PermissionProfile | null) => {
      if (typeof systemService.setCommandSandboxSettings !== "function") {
        throw new Error("This host cannot change command sandbox settings.");
      }
      await systemService.setCommandSandboxSettings({ scope: "profile", id, profile });
      // The answer describes no project; read the view again for the project this hook serves.
      await refresh();
      window.dispatchEvent(new Event(COMMAND_SANDBOX_CHANGED_EVENT));
    },
    [refresh, systemService],
  );

  const credentialService = resolution.services.credentialService;
  const saveBrokerSecret = useCallback(
    async (name: string, secret: string | null) => {
      const key = `${CREDENTIAL_BROKER_CREDENTIAL_PREFIX}${name}`;
      if (secret === null) await credentialService.delete(key);
      else await credentialService.save(key, secret);
    },
    [credentialService],
  );

  return {
    view,
    loading,
    unavailable,
    error,
    refresh,
    saveProjectPolicy,
    saveProjectPrivateStateGuardOptOut,
    saveDefaultPolicy,
    saveProfile,
    saveBrokerSecret,
  };
}
