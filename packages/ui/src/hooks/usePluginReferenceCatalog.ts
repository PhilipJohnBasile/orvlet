import { useEffect, useMemo, useRef, useState } from "react";
import type {
  OrvletPluginReferenceCatalogEntry,
  OrvletPluginsReferenceCatalogResult,
} from "@orvlet/shared";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

interface PluginReferenceCatalogState {
  entries: OrvletPluginReferenceCatalogEntry[];
  authority: "session" | "workspace" | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_STATE: PluginReferenceCatalogState = {
  entries: [],
  authority: null,
  loading: false,
  error: null,
};

interface ScopedPluginReferenceCatalogState {
  scope: object | null;
  value: PluginReferenceCatalogState;
}

const EMPTY_SCOPED_STATE: ScopedPluginReferenceCatalogState = {
  scope: null,
  value: EMPTY_STATE,
};

interface PluginReferenceCatalogOptions {
  preferredRemoteSessionId?: string;
  /** Re-examination generations; re-examining when the menu is re-opened, closing the menu is not empty of the carried directory. */
  refreshRevision?: number;
  /** Only the present runtime The same not yet completed Session the request; settle Released immediately. */
  dedupeSessionRequest?: boolean;
  suppressErrorLog?: boolean;
}

let sessionCatalogRequests = new WeakMap<
  object,
  Map<string, Promise<OrvletPluginsReferenceCatalogResult>>
>();

function releaseSessionCatalogRequest(
  services: object,
  serviceCache: Map<string, Promise<OrvletPluginsReferenceCatalogResult>>,
  requestKey: string,
  request: Promise<OrvletPluginsReferenceCatalogResult>,
): void {
  // success Promise He was permanent and Agent runtime After the change, the new continues
  // Runtime of the Session authority. The cache can only be claimed in-flight by a single flight; old requests
  // settle/unmount cannot be mistaken for a key change; the new request has replaced it.
  if (serviceCache.get(requestKey) !== request) return;
  serviceCache.delete(requestKey);
  if (serviceCache.size === 0) {
    sessionCatalogRequests.delete(services);
  }
}

function releaseSessionCatalogRequestWhenSettled(
  services: object,
  serviceCache: Map<string, Promise<OrvletPluginsReferenceCatalogResult>>,
  requestKey: string,
  request: Promise<OrvletPluginsReferenceCatalogResult>,
): void {
  const release = () => releaseSessionCatalogRequest(services, serviceCache, requestKey, request);
  void request.then(release, release);
}

/**
 * Plugin reference dialog catalog.
 * Authority is decided by sessionId: null (new draft) → the workspace's current catalog;
 * non-null (a session already exists) → the session-owned catalog created when the session is cold.
 * The result is keyed by `workspaceKey + sessionId + runtime restart generation + request number`: after a key change or a new request is sent,
 * returns from the previous workspace/session/runtime generation are all discarded and cannot be returned to the new target.
 */
export function usePluginReferenceCatalog(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  sessionId: string | null,
  enabled: boolean,
  options?: PluginReferenceCatalogOptions,
): PluginReferenceCatalogState {
  const resolution = useWorkspaceServicesResolution(
    workspacePath,
    options?.preferredRemoteSessionId,
    workspaceIdentity,
  );
  const [scopedState, setScopedState] =
    useState<ScopedPluginReferenceCatalogState>(EMPTY_SCOPED_STATE);
  const [runtimeRevision, setRuntimeRevision] = useState(0);
  const requestSeqRef = useRef(0);
  // Unified identity/partition: workspaceKey = workspaceIdentity?.trim() || workspacePath.
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const remoteSessionId =
    resolution.remoteSessionId ?? options?.preferredRemoteSessionId ?? undefined;
  // Remote attachment also governs the same workspace/session boundary; when it changes, the remote runtime
  // The old process generation's catalog Promise should not be frozen.
  const requestKey = `${workspaceKey}|${remoteSessionId ?? "local"}|${sessionId ?? "draft"}|runtime:${runtimeRevision}|refresh:${options?.refreshRevision ?? 0}`;
  const services = resolution.services;
  const rpcReady = resolution.rpcReady;

  useEffect(() => {
    if (!enabled || !workspacePath || !sessionId || !rpcReady) return;
    const subscription = services.orvletAgentService.onAgentRuntimeRestarted((event) => {
      if (event.workspaceKey !== workspaceKey) return;
      // Runtime restart after workspace/session/attachment It may remain unchanged; clearly advancing generations,
      // Let the old authority The first one fails and guarantees a new runtime must be re-implemented RPC.
      setRuntimeRevision((current) => current + 1);
    });
    return () => subscription.dispose();
  }, [enabled, rpcReady, services, sessionId, workspaceKey, workspacePath]);
  // Every time Picker to reopen, workspace/session/remote attachment change, or services
  // When instances are re-connected, new request identity is created. rendering accepts only the same scope The result, therefore effect not yet
  // The first request will not be briefly revealed authority of catalog.
  const requestScope = useMemo(
    () => ({}),
    [enabled, remoteSessionId, requestKey, rpcReady, services, workspacePath],
  );

  useEffect(() => {
    if (!enabled || !workspacePath || !rpcReady) {
      return;
    }
    const seq = ++requestSeqRef.current;
    let cancelled = false;
    setScopedState({
      scope: requestScope,
      value: { entries: [], authority: null, loading: true, error: null },
    });
    const params = {
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    let request: Promise<OrvletPluginsReferenceCatalogResult>;
    let requestServiceCache: Map<string, Promise<OrvletPluginsReferenceCatalogResult>> | undefined;
    if (options?.dedupeSessionRequest && sessionId) {
      let serviceCache = sessionCatalogRequests.get(services);
      if (!serviceCache) {
        serviceCache = new Map();
        sessionCatalogRequests.set(services, serviceCache);
      }
      const cached = serviceCache.get(requestKey);
      request = cached ?? services.pluginManagementService.getPluginReferenceCatalog(params);
      requestServiceCache = serviceCache;
      if (!cached) {
        serviceCache.set(requestKey, request);
        releaseSessionCatalogRequestWhenSettled(services, serviceCache, requestKey, request);
      }
    } else {
      request = services.pluginManagementService.getPluginReferenceCatalog(params);
    }
    request
      .then((result) => {
        if (cancelled || seq !== requestSeqRef.current) return;
        setScopedState({
          scope: requestScope,
          value: {
            entries: result.plugins,
            authority: result.authority,
            loading: false,
            error: null,
          },
        });
      })
      .catch((error: unknown) => {
        if (cancelled || seq !== requestSeqRef.current) return;
        const message = error instanceof Error ? error.message : String(error);
        // fail closed: When the search fails Picker Showing error, not returning to another authority The data.
        if (!options?.suppressErrorLog) {
          logger.warn("[usePluginReferenceCatalog] withdrawn Plugin citation catalog failed", {
            error: message,
            requestKey,
          });
        }
        setScopedState({
          scope: requestScope,
          value: {
            entries: [],
            authority: null,
            loading: false,
            error: message,
          },
        });
      });
    return () => {
      cancelled = true;
      if (requestServiceCache) {
        releaseSessionCatalogRequest(services, requestServiceCache, requestKey, request);
      }
    };
    // requestKey has been covered workspaceKey and sessionId The combination changes.
  }, [
    enabled,
    options?.dedupeSessionRequest,
    options?.suppressErrorLog,
    remoteSessionId,
    requestKey,
    requestScope,
    rpcReady,
    services,
    sessionId,
    workspaceIdentity,
    workspacePath,
  ]);

  if (!enabled || !workspacePath || !rpcReady || scopedState.scope !== requestScope) {
    return EMPTY_STATE;
  }
  return scopedState.value;
}
