// By endpoint + workspaceKey recycled SessionsIndexStore registration
// (reference count) — more pane / multiple lists
// Consumer Parallel Subscription Base: The same endpoint the same workspace Many consumers share one sessions-index Subscribe to
// (When the source of data is cut, useGlobalTaskList such treatment workspace scope Groups, cannot be scope to be hook of
// The consumer is here SessionDataLayer of per-session acquire/release The Composite.
// Added key endpoint dimension — remote shard (web / remote control of
// the phone / SSH workspace) of sessions-index
// Go each other endpoint of agentService proxy, same workspaceKey differently endpoint cannot be shared store.
import type { IOrvletAgentService } from "@orvlet/services";
import { logger } from "@/logger.js";
import { remoteAgentServiceGeneration } from "@/lib/remoteAgentServiceGeneration.js";
import { findRemoteWorkspaceSessionIdForAgentService } from "@/store/remoteWorkspaceSessionStore.js";
import { createAgentSessionsIndexTransport } from "@/v4/agentSessionsIndexTransport.js";
import { SessionsIndexStore } from "@/v4/sessionsIndexStore.js";

/** Registration is required agentService The Strong (= transport The dependency side is easy to test the injection). */
export type SessionsIndexAgentService = Pick<
  IOrvletAgentService,
  | "subscribeSessionsIndexV4"
  | "resyncSessionsIndexV4"
  | "helloConversationV4"
  | "initializeConversationV4"
  | "unsubscribeSessionsIndexV4"
  | "onDynamicSessionsIndexFrame"
  | "onAgentRuntimeRestarted"
>;

interface RegistryEntry {
  key: string;
  scope: SessionsIndexScope;
  /** Forwards store changes to registry observers (see observeAllSessionsIndexes). */
  observerUnsub: () => void;
  agentService: SessionsIndexAgentService;
  agentServiceGeneration: number;
  store: SessionsIndexStore;
  refCount: number;
}

const registry = new Map<string, RegistryEntry>();
const registryObservers = new Set<() => void>();

function notifyRegistryObservers(): void {
  for (const observer of registryObservers) {
    try {
      observer();
    } catch (error) {
      logger.warn("[v4-sessions-index] registry observer failed", error);
    }
  }
}

export interface LiveSessionsIndexScope {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Remote session id of a remote host's index; absent for the local Host. */
  endpointKey?: string;
  sessions: ReturnType<SessionsIndexStore["getSessions"]>;
}

/**
 * Every sessions index this window currently subscribes to, with its workspace. Read-only; used by
 * the waiting-approvals indicator to find tasks blocked on an approval in any open project.
 */
export function listLiveSessionsIndexes(): LiveSessionsIndexScope[] {
  return [...registry.values()].map((entry) => ({
    workspacePath: entry.scope.workspacePath,
    ...(entry.scope.workspaceIdentity ? { workspaceIdentity: entry.scope.workspaceIdentity } : {}),
    ...(entry.scope.endpointKey && entry.scope.endpointKey !== LOCAL_SESSIONS_INDEX_ENDPOINT
      ? { endpointKey: entry.scope.endpointKey }
      : {}),
    sessions: entry.store.getSessions(),
  }));
}

/** Called when any registered sessions index changes or an index is added or removed. */
export function observeAllSessionsIndexes(observer: () => void): () => void {
  registryObservers.add(observer);
  return () => {
    registryObservers.delete(observer);
  };
}
const entriesByStore = new WeakMap<SessionsIndexStore, RegistryEntry>();
/** has been reported endpoint Unconformity scope; the same scope Repeated acquire (Heavy rendering/Multiple consumers) fall only one log. */
const reportedScopeEndpointMismatches = new Set<string>();

/** The aircraft endpoint The key (and task list shardKey The line is consistent). */
export const LOCAL_SESSIONS_INDEX_ENDPOINT = "__base__";

export interface SessionsIndexScope {
  /** workspace Use of key (= services resolveWorkspaceKey and the way: workspaceIdentity ?? workspacePath). */
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** endpoint The Dimension: remote shard of remoteSessionId; Lack of province = The aircraft __base__. */
  endpointKey?: string;
}

/**
 * The diagnosis: scope declared endpoint must be with agentService The real distance session One, otherwise the same
 * remote workspace It will be registered in two articles, to the same topic Two subscriptions, and CLI against connection/topic Only retain
 * The latest one — the first subscription is silently replaced, and the
 * side bar is not received from there and there is no error
 * (as Settings tab when covered Root Losted remoteSessionId)There is nothing in the production journal renderer trace; rely only on
 * RPC Fingerprint repressions; here lifecycle The channel is shut down, so that the same key is not consistent directly visible in the user log. only record, not change the key.
 */
function reportScopeEndpointMismatch(
  scope: SessionsIndexScope,
  agentService: SessionsIndexAgentService,
): void {
  const remoteSessionId = findRemoteWorkspaceSessionIdForAgentService(agentService);
  if (!remoteSessionId) return;
  const endpointKey = scope.endpointKey ?? LOCAL_SESSIONS_INDEX_ENDPOINT;
  if (endpointKey === remoteSessionId) return;
  const reportKey = `${endpointKey}\0${scope.workspaceKey}\0${remoteSessionId}`;
  if (reportedScopeEndpointMismatches.has(reportKey)) return;
  reportedScopeEndpointMismatches.add(reportKey);
  logger.lifecycle.warn("[v4-sessions-index] scope endpoint Unconformity with the remote agent", {
    event: "v4.sessions_index.scope_endpoint_mismatch",
    endpointKey,
    remoteSessionId,
    workspaceKey: scope.workspaceKey,
    workspacePath: scope.workspacePath,
  });
}

function createSessionsIndexTransport(
  scope: SessionsIndexScope,
  agentService: SessionsIndexAgentService,
) {
  const workspaceIdentity = scope.workspaceIdentity?.trim();
  return createAgentSessionsIndexTransport(agentService, {
    workspacePath: scope.workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  });
}

/** Registration key = endpoint + workspaceKey (same workspaceKey differently endpoint not to share). */
export function buildSessionsIndexEntryKey(
  scope: Pick<SessionsIndexScope, "workspaceKey" | "endpointKey">,
  agentService?: SessionsIndexAgentService,
): string {
  const entryKey = `${scope.endpointKey ?? LOCAL_SESSIONS_INDEX_ENDPOINT}\0${scope.workspaceKey}`;
  return agentService
    ? `${entryKey}\0service-generation:${remoteAgentServiceGeneration(agentService)}`
    : entryKey;
}

/** take/Build some endpoint+workspace The Sharing sessions-index store, refCount++(first acquire initiate the subscription). */
export function acquireSessionsIndex(
  scope: SessionsIndexScope,
  agentService: SessionsIndexAgentService,
): SessionsIndexStore {
  reportScopeEndpointMismatch(scope, agentService);
  const entryKey = buildSessionsIndexEntryKey(scope);
  const incomingServiceGeneration = remoteAgentServiceGeneration(agentService);
  const existing = registry.get(entryKey);
  if (existing?.agentService === agentService) {
    existing.refCount += 1;
    return existing.store;
  }
  if (
    existing &&
    (scope.endpointKey ?? LOCAL_SESSIONS_INDEX_ENDPOINT) !== LOCAL_SESSIONS_INDEX_ENDPOINT
  ) {
    existing.refCount += 1;
    // remote RPC proxy During the period, different React consumer It may be a short time for the new old service.
    // CLI against connection/topic Save only the last subscription; if you create the second in parallel store, previous store
    // It will continue to show live/The vacuum fast picture will never be received scope Fixed use of the same store, and according to service
    // generation Single and serial shift transport; The late old consumer not allowed to transport Cut it back.
    if (incomingServiceGeneration > existing.agentServiceGeneration) {
      existing.agentService = agentService;
      existing.agentServiceGeneration = incomingServiceGeneration;
      const transport = createSessionsIndexTransport(scope, agentService);
      // any middle proxy of subscribe It may be permanent pending, Changes can not wait
      // The previous one I/O. store generation It will synchronize detach previous transport, And let the late result fail itself.
      void existing.store.replaceTransport(transport).catch((error) => {
        logger.warn("[v4-sessions-index] remote transport replacement failed", error);
      });
    }
    return existing.store;
  }
  if (existing) {
    // local __base__ Keep the original life cycle: service A new generation is created store; previous consumer
    // followed cleanup still under store Identity accurate release, No mistake in the new terms refCount.
    registry.delete(entryKey);
    if (existing.refCount <= 0) {
      existing.observerUnsub();
      existing.store.close();
      entriesByStore.delete(existing.store);
    }
  }
  const store = new SessionsIndexStore();
  const transport = createSessionsIndexTransport(scope, agentService);
  // The initial subscribe Maybe in the old RPC proxy Permanent after being destroyed pending. Change of team cannot
  // Waiting for the old I/O; replaceTransport will be used store generation Failure is late to the result.
  void store.connect(transport, { forceSnapshot: true });
  const entry: RegistryEntry = {
    key: entryKey,
    scope,
    observerUnsub: store.subscribe(notifyRegistryObservers),
    agentService,
    agentServiceGeneration: incomingServiceGeneration,
    store,
    refCount: 1,
  };
  registry.set(entryKey, entry);
  entriesByStore.set(store, entry);
  notifyRegistryObservers();
  return store;
}

/** refCount--, to zero close + Removing ( removing ) + to listen to it). */
export function releaseSessionsIndex(
  scope: Pick<SessionsIndexScope, "workspaceKey" | "endpointKey">,
  store: SessionsIndexStore,
): void {
  const entryKey = buildSessionsIndexEntryKey(scope);
  const entry = entriesByStore.get(store);
  if (!entry || entry.key !== entryKey) return;
  entry.refCount -= 1;
  if (entry.refCount <= 0) {
    entry.observerUnsub();
    entry.store.close();
    entriesByStore.delete(entry.store);
    if (registry.get(entryKey) === entry) registry.delete(entryKey);
    notifyRegistryObservers();
  }
}
