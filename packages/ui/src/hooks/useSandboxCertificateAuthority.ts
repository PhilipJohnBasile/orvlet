// Settings → Command sandbox: the sandbox certificate authority (specs/command-sandbox.md,
// "Sandbox certificate authority"; row 2710). Local macOS desktop workspaces execute Keychain
// operations in Electron Main via IPlatformService so macOS SecurityAgent / Touch ID prompts
// present reliably; remote workspaces and non-desktop clients use the workspace Host's systemService.
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SandboxCertificateAuthorityChange,
  SandboxCertificateAuthorityStatus,
} from "@orvlet/shared/sandbox-ca";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface SandboxCertificateAuthorityState {
  status: SandboxCertificateAuthorityStatus | null;
  loading: boolean;
  busy: boolean;
  unavailable: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  install: () => Promise<SandboxCertificateAuthorityChange | null>;
  rotate: () => Promise<SandboxCertificateAuthorityChange | null>;
  remove: () => Promise<SandboxCertificateAuthorityChange | null>;
}

export function useSandboxCertificateAuthority(target: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}): SandboxCertificateAuthorityState {
  const platform = useOptionalPlatform();
  const resolution = useWorkspaceServicesResolution(
    target.workspacePath?.trim() || null,
    undefined,
    target.workspaceIdentity?.trim() || null,
  );
  const systemService = resolution.services.systemService;
  const useDesktopMain =
    !resolution.isRemoteTarget && typeof platform?.getSandboxCertificateAuthority === "function";
  const unavailable = useDesktopMain
    ? false
    : typeof systemService.getSandboxCertificateAuthority !== "function";
  const ready = useDesktopMain || resolution.rpcReady;
  const [status, setStatus] = useState<SandboxCertificateAuthorityStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const versionRef = useRef(0);

  const refresh = useCallback(async () => {
    if (unavailable || !ready) {
      setLoading(false);
      return;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    try {
      const next = useDesktopMain
        ? await platform?.getSandboxCertificateAuthority?.()
        : await systemService.getSandboxCertificateAuthority?.();
      if (versionRef.current !== version || !next) return;
      setStatus(next);
      setError(null);
    } catch (cause) {
      if (versionRef.current !== version) return;
      setError(cause instanceof Error ? cause.message : "The sandbox certificate authority could not be read.");
      logger.warn("[sandbox-ca] status failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      if (versionRef.current === version) setLoading(false);
    }
  }, [platform, ready, systemService, unavailable, useDesktopMain]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const change = useCallback(
    async (
      action: (() => Promise<SandboxCertificateAuthorityChange | undefined>) | undefined,
    ): Promise<SandboxCertificateAuthorityChange | null> => {
      if (!action || busy) return null;
      setBusy(true);
      setError(null);
      try {
        const result = await action();
        if (!result) return null;
        setStatus(result.status);
        if (result.message) setError(result.message);
        return result;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The certificate trust could not be changed.");
        return null;
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  const installAction = useDesktopMain
    ? platform?.installSandboxCertificateAuthority?.bind(platform)
    : systemService.installSandboxCertificateAuthority?.bind(systemService);
  const rotateAction = useDesktopMain
    ? platform?.rotateSandboxCertificateAuthority?.bind(platform)
    : systemService.rotateSandboxCertificateAuthority?.bind(systemService);
  const removeAction = useDesktopMain
    ? platform?.removeSandboxCertificateTrust?.bind(platform)
    : systemService.removeSandboxCertificateTrust?.bind(systemService);

  return {
    status,
    loading,
    busy,
    unavailable,
    error,
    refresh,
    install: () => change(installAction),
    rotate: () => change(rotateAction),
    remove: () => change(removeAction),
  };
}
