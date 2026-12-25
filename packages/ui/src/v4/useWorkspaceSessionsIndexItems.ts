// Take a workspace-scoped sessions-index Session as OrvletTaskMeta[] (reactive),
// Real-time activity/detail introduction for the sidebar; the permanent row collection is provided by tasks-index.
// Multiple consumer sharing: the same endpoint+workspace The subscription sessionsIndexRegistry Reference to the counting reuse (ground base).
// scope carrying endpoint Dimensions and that endpoint of agentService (resolveWorkspaceServices of the product,
// remote shard (web/Remote control of the phone/SSH workspace)by @orvlet/rpc proxy Go the same one sessions-index The link.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { compareOrvletTaskListItems } from "@/lib/taskListOrdering.js";
import { mapSessionSummaryToTaskMeta } from "@/v4/mapSessionSummaryToTaskMeta.js";
import {
  buildTaskListItemIdentityKey,
  stabilizeTaskListItems,
} from "@/v4/taskListItemStabilization.js";
import {
  LOCAL_SESSIONS_INDEX_ENDPOINT,
  buildSessionsIndexEntryKey,
  type SessionsIndexAgentService,
  type SessionsIndexScope,
} from "@/v4/sessionsIndexRegistry.js";
import type { SessionsIndexStore } from "@/v4/sessionsIndexStore.js";
import {
  WorkspaceSessionsIndexSubscriptionSet,
  type WorkspaceSessionsIndexBinding,
} from "@/v4/workspaceSessionsIndexSubscriptionSet.js";

export interface WorkspaceSessionsIndexScope {
  workspacePath: string;
  workspaceIdentity?: string;
  /** endpoint The size ( remote shard of remoteSessionId); Lack of province = The aircraft __base__. */
  endpointKey?: string;
  /** scope which belongs endpoint of agent service (resolveWorkspaceServices Products; lack of land = base services. */
  agentService?: SessionsIndexAgentService;
}

interface WorkspaceSessionsIndexItemsResult {
  /** Syndication session meta (running The rest; the rest updatedAt The order; tick Driving recount, reference to stability). */
  items: OrvletTaskMeta[];
  /**
   * each of endpoint + workspace scope It is only read. include service binding and store of
   * logEpoch/seq, for the excess tasks-index membership join Reject the old activity The Photo.
   */
  sourceRevisionByScopeKey: Readonly<Record<string, string>>;
  /**
   * Subscribed but not received the first snapshot of endpoint ("__base__" or remoteSessionId).
   * Consumers use it loading/syncing It is advisable to avoid the list as empty when the remote first point does not arrive.
   */
  hydratingEndpointKeys: string[];
}

/** workspace Repeated key = services resolveWorkspaceKey and the way ( identity ?? path). */
function workspaceKeyOf(scope: WorkspaceSessionsIndexScope): string {
  return scope.workspaceIdentity?.trim() || scope.workspacePath;
}

function entryKeyOf(scope: WorkspaceSessionsIndexScope): string {
  return buildSessionsIndexEntryKey({
    workspaceKey: workspaceKeyOf(scope),
    ...(scope.endpointKey ? { endpointKey: scope.endpointKey } : {}),
  });
}

export function buildWorkspaceSessionsIndexSourceKey(
  scope: Pick<WorkspaceSessionsIndexScope, "workspacePath" | "workspaceIdentity" | "endpointKey">,
): string {
  return entryKeyOf(scope);
}

function toRegistryScope(scope: WorkspaceSessionsIndexScope): SessionsIndexScope {
  return {
    workspaceKey: workspaceKeyOf(scope),
    workspacePath: scope.workspacePath,
    ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    ...(scope.endpointKey ? { endpointKey: scope.endpointKey } : {}),
  };
}

function buildScopeBindingKey(
  scope: WorkspaceSessionsIndexScope,
  agentService: SessionsIndexAgentService,
): string {
  return `${buildSessionsIndexEntryKey(toRegistryScope(scope), agentService)}\0path:${scope.workspacePath}`;
}

/** store Not holding anything yet snapshot (connecting/The first one has not arrived); error Not counted hydrating (Avoid permanent loading). */
function isHydratingStore(store: SessionsIndexStore): boolean {
  return (
    store.getState().workspaceId === null &&
    (store.getStatus() === "idle" || store.getStatus() === "connecting")
  );
}

/**
 * Subscription is given workspace scope of sessions-index, gathered out OrvletTaskMeta[](running The rest, the rest, and the rest updatedAt and the order).
 * The life cycle: scope When the collection changes according to the quotation acquire/release Shared store; No one store The change is recounting.
 * sessions-index The change is conflated Low frequency list events, not high frequency snapshot.
 */
export function useWorkspaceSessionsIndexItems(
  scopes: WorkspaceSessionsIndexScope[],
): WorkspaceSessionsIndexItemsResult {
  const baseServices = useBaseWorkspaceServices();
  const baseAgentService = baseServices.orvletAgentService;

  // scope Signature stabilization, avoiding coordination of each rendering; effect/memo through ref Read the latest content equal price scopes.
  // endpointKey, workspacePath or agentService generation Changes will change signature.
  const signature = useMemo(
    () =>
      scopes
        .map((scope) => {
          const agentService = scope.agentService ?? baseAgentService;
          return agentService
            ? buildScopeBindingKey(scope, agentService)
            : `${entryKeyOf(scope)} ${scope.workspacePath} service-unavailable`;
        })
        .sort()
        .join("|"),
    [scopes, baseAgentService],
  );
  const scopesRef = useRef(scopes);
  scopesRef.current = scopes;

  // tick: No one store Changes +1, Driving the gathering memo and recount.
  const [tick, setTick] = useState(0);
  const bumpTick = useCallback(() => setTick((n) => n + 1), []);
  const subscriptionSetRef = useRef<WorkspaceSessionsIndexSubscriptionSet | null>(null);
  if (subscriptionSetRef.current === null) {
    subscriptionSetRef.current = new WorkspaceSessionsIndexSubscriptionSet(bumpTick);
  }
  const subscriptionSet = subscriptionSetRef.current;

  useEffect(() => {
    const bindings: WorkspaceSessionsIndexBinding[] = [];
    for (const scope of scopesRef.current) {
      // Defence: Testing/There may be no lower environment orvletAgentService (sessions-index No subscription at this time scope.
      const agentService = scope.agentService ?? baseAgentService;
      if (!agentService) {
        continue;
      }
      bindings.push({ scope: toRegistryScope(scope), agentService });
    }
    subscriptionSet.reconcile(bindings);
    // signature covered scopes, endpoint, workspacePath and service generation the change;
    // reconcile only acquire/release A real change of connection.
  }, [signature, baseAgentService, subscriptionSet]);

  useEffect(
    () => () => {
      subscriptionSet.dispose();
    },
    [subscriptionSet],
  );

  // from each store Syndication session → OrvletTaskMeta + hydration The state ( tick Driving recount, reference to stability).
  const previousItemsRef = useRef<OrvletTaskMeta[]>([]);
  const previousHydratingRef = useRef<string[]>([]);
  return useMemo(() => {
    const metas: OrvletTaskMeta[] = [];
    const hydratingEndpointKeys = new Set<string>();
    const sourceRevisionByScopeKey: Record<string, string> = {};
    const previousByKey = new Map(
      previousItemsRef.current.map((meta) => [buildTaskListItemIdentityKey(meta), meta]),
    );
    for (const scope of scopesRef.current) {
      const sourceKey = entryKeyOf(scope);
      const agentService = scope.agentService ?? baseAgentService;
      const bindingRevision = agentService
        ? buildScopeBindingKey(scope, agentService)
        : `${sourceKey} service-unavailable`;
      const store = subscriptionSet.getStore({
        workspaceKey: workspaceKeyOf(scope),
        ...(scope.endpointKey ? { endpointKey: scope.endpointKey } : {}),
      });
      if (!store) {
        sourceRevisionByScopeKey[sourceKey] = `${bindingRevision}:missing`;
        continue;
      }
      const storeState = store.getState();
      sourceRevisionByScopeKey[sourceKey] =
        `${bindingRevision}:${storeState.logEpoch ?? "none"}:${storeState.seq}:${store.getStatus()}`;
      if (isHydratingStore(store)) {
        hydratingEndpointKeys.add(scope.endpointKey ?? LOCAL_SESSIONS_INDEX_ENDPOINT);
      }
      for (const summary of store.getSessions()) {
        metas.push(
          mapSessionSummaryToTaskMeta(summary, {
            workspacePath: scope.workspacePath,
            ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
            previous: previousByKey.get(buildSummaryIdentityKey(scope, summary.sessionId)),
          }),
        );
      }
    }
    metas.sort((a, b) => compareOrvletTaskListItems(a, b, "updated"));
    // each of tick Rebuilt in full metas, Even if the content is completely unchanged (e.g. cold recovery) seed Change to
    // live Projects only change the list not consumed preview The fields, the downside will also be"New number reference"With new data:
    // grouped view of the whole tree refresh, workspace cache is stored
    // invalidate, all lists republish —
    // manifested as"Open a history task and recharge the entire list on the left". This is a reference to stabilization:
    // The content equation reuse the old object; the whole table equation reused the old number group, allowing it to depend on the number identity effect All the short roads.
    const items = stabilizeTaskListItems(previousItemsRef.current, metas);
    previousItemsRef.current = items;
    const nextHydrating = [...hydratingEndpointKeys].sort();
    const hydrating =
      nextHydrating.length === previousHydratingRef.current.length &&
      nextHydrating.every((key, index) => key === previousHydratingRef.current[index])
        ? previousHydratingRef.current
        : nextHydrating;
    previousHydratingRef.current = hydrating;
    return {
      items,
      sourceRevisionByScopeKey,
      hydratingEndpointKeys: hydrating,
    };
  }, [signature, subscriptionSet, tick]);
}

function buildSummaryIdentityKey(scope: WorkspaceSessionsIndexScope, sessionId: string): string {
  return `${scope.workspaceIdentity?.trim() || scope.workspacePath}::${sessionId}`;
}
