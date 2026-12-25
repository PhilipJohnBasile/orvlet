import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import {
  allowedExtensionModelProviders,
  type ExtensionModelProviderOption,
} from "@/lib/extensionModelSelection.js";
import { logger } from "@/logger.js";

/** Fired by Settings → Extensions after a successful change, so pickers read the providers again. */
export const EXTENSION_MODEL_PROVIDERS_CHANGED_EVENT = "orvlet:extension-model-providers-changed";

export function notifyExtensionModelProvidersChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(EXTENSION_MODEL_PROVIDERS_CHANGED_EVENT));
}

const EMPTY: readonly ExtensionModelProviderOption[] = Object.freeze([]);

/**
 * The allowed model providers of the workspace's extensions, read on the host that runs the
 * workspace through `extensions/list` (specs/extensions-model-providers.md, "Where the models are
 * offered"). Empty while loading, for an unready connection and when reading fails.
 */
export function useExtensionModelProviders(target: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  enabled?: boolean;
}): readonly ExtensionModelProviderOption[] {
  const workspacePath = target.workspacePath?.trim() || undefined;
  const workspaceIdentity = target.workspaceIdentity?.trim() || undefined;
  const enabled = target.enabled !== false;
  const resolution = useWorkspaceServicesResolution(workspacePath ?? null, undefined, workspaceIdentity ?? null);
  const agentService = resolution.services.orvletAgentService;
  const remoteSessionId = resolution.remoteSessionId ?? undefined;
  const rpcReady = resolution.rpcReady;
  const [providers, setProviders] = useState<readonly ExtensionModelProviderOption[]>(EMPTY);
  const versionRef = useRef(0);

  const read = useCallback(async () => {
    const version = versionRef.current + 1;
    versionRef.current = version;
    if (!enabled || !workspacePath || !rpcReady) {
      setProviders(EMPTY);
      return;
    }
    try {
      const list = await agentService.listExtensions({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
      if (versionRef.current !== version) return;
      const next = allowedExtensionModelProviders(list);
      setProviders((current) => (sameProviders(current, next) ? current : next));
    } catch (cause) {
      if (versionRef.current !== version) return;
      logger.warn("[extensions] reading extension model providers failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      setProviders(EMPTY);
    }
  }, [agentService, enabled, remoteSessionId, rpcReady, workspaceIdentity, workspacePath]);

  useEffect(() => {
    void read();
    if (typeof window === "undefined") return undefined;
    const reread = () => void read();
    window.addEventListener(EXTENSION_MODEL_PROVIDERS_CHANGED_EVENT, reread);
    return () => {
      window.removeEventListener(EXTENSION_MODEL_PROVIDERS_CHANGED_EVENT, reread);
      versionRef.current += 1;
    };
  }, [read]);

  return providers;
}

function sameProviders(
  left: readonly ExtensionModelProviderOption[],
  right: readonly ExtensionModelProviderOption[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
