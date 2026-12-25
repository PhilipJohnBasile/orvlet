// Service wiring helpers split out of peerEnvironmentService.ts to keep each module bounded and
// easy to audit: Live/RouteManager creation, PeerInsights/DelegationService construction, and
// Settings action dispatch.
import {
  linkState,
  ROUTE_PROBE_TIMEOUT_MS,
  type PeerEnvironmentsAction,
  type PeerResourceReport,
  type PeerUsageAnswer,
  type RemoteThreadsReadOnlyResult,
} from "@orvlet/shared/peer-environments";
import { DelegationService } from "./delegationService.js";
import { revokeLinkOn, routeChange, type Live } from "./peerEnvironmentActions.js";
import { PeerInsights } from "./peerEnvironmentInsights.js";
import type { PeerEnvironmentFile, StoredEnvironment } from "./peerEnvironmentStore.js";
import { nextGroupLabels } from "./peerGroupLabels.js";
import {
  pinnedJsonRequest,
  probeRouteOverHttps,
  RouteManager,
  type PinnedRequestInput,
  type PinnedResponse,
  type RouteProbe,
} from "./peerRoutes.js";
import { adoptObservedLinkExpiry, fetchPeerTopologyLinks, renewPeerLinkOn } from "./peerTransitiveClient.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export function createLiveEnvironment(
  stored: StoredEnvironment,
  token: string,
  options: {
    probe?: RouteProbe;
    now: () => number;
    probeTimeoutMs?: number;
    newId: () => string;
    onRoutesUpdated: (live: Live, routes: StoredEnvironment["routes"]) => void;
    onExpiryAdopted: () => void;
    onChanged: () => void;
  },
): Live {
  const live: Live = {
    stored,
    token,
    hostName: null,
    error: null,
    manager: new RouteManager(stored.routes, {
      probe: options.probe ?? probeRouteOverHttps,
      now: options.now,
      token: () => live.token,
      fingerprint: stored.fingerprint,
      probeTimeoutMs: options.probeTimeoutMs ?? ROUTE_PROBE_TIMEOUT_MS,
      newRouteId: options.newId,
      onRoutesChanged: (routes) => options.onRoutesUpdated(live, routes),
      onActiveChanged: (active) => {
        live.hostName = active?.session.host.name ?? live.hostName;
        live.error = active ? null : "No saved route answers.";
        if (adoptObservedLinkExpiry(live, active?.session.session?.expiresAt, options.now(), active?.session.session?.maxExpiresAt)) {
          options.onExpiryAdopted();
        }
        options.onChanged();
      },
    }),
  };
  return live;
}

export function createServiceInsights(options: {
  file: () => PeerEnvironmentFile;
  localProjectNames?: () => Promise<string[]>;
  liveValues: () => Iterable<Live>;
  call: (id: string, input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs?: number }) => Promise<PinnedResponse>;
  localResources?: () => PeerResourceReport;
  localUsage?: () => Promise<PeerUsageAnswer>;
  delegations: () => ReturnType<DelegationService["list"]>;
  remoteThreads: (environmentId: string) => Promise<RemoteThreadsReadOnlyResult>;
}): PeerInsights {
  return new PeerInsights({
    file: options.file,
    ...(options.localProjectNames ? { localProjectNames: options.localProjectNames } : {}),
    environments: () => [...options.liveValues()].map((live) => ({ stored: live.stored, connected: live.manager.getActive() !== null })),
    call: options.call,
    ...(options.localResources ? { localResources: options.localResources } : {}),
    ...(options.localUsage ? { localUsage: options.localUsage } : {}),
    delegations: options.delegations,
    topologyLinks: () =>
      fetchPeerTopologyLinks(
        [...options.liveValues()].map((live) => ({
          id: live.stored.id,
          name: live.stored.name,
          connected: live.manager.getActive() !== null,
          linkAccess: live.stored.link?.access ?? null,
        })),
        options.call,
      ),
    remoteThreads: options.remoteThreads,
  });
}

export function createServiceDelegations(options: {
  delegationsPath?: string;
  delegationPollMs?: number;
  now: () => number;
  logger: Logger;
  onChanged: () => void;
  getLive: (id: string) => Live | undefined;
  linksEnabled: () => boolean;
  call: (id: string, input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs?: number }) => Promise<PinnedResponse>;
}): DelegationService | null {
  if (!options.delegationsPath) return null;
  return new DelegationService({
    path: options.delegationsPath,
    now: options.now,
    logger: options.logger,
    ...(options.delegationPollMs ? { pollMs: options.delegationPollMs } : {}),
    onChanged: options.onChanged,
    peers: {
      linkOf: (id) => {
        const live = options.getLive(id);
        return live?.stored.link ? { state: linkState(live.stored.link, options.now()) } : null;
      },
      linksEnabled: options.linksEnabled,
      call: options.call,
    },
  });
}

export interface PeerActionDispatchContext {
  file: () => PeerEnvironmentFile;
  now: () => number;
  newId: () => string;
  request: () => (input: PinnedRequestInput) => Promise<PinnedResponse>;
  requireLive: (environmentId: string) => Live;
  removeLive: (environmentId: string) => void;
  addEnvironment: (action: Extract<PeerEnvironmentsAction, { type: "add" }>) => Promise<void>;
  patchEnvironment: (environmentId: string, patch: Partial<StoredEnvironment>) => Promise<void>;
  patchFile: (patch: Partial<PeerEnvironmentFile>) => Promise<void>;
  persist: () => Promise<void>;
  afterManagerChange: (live: Live) => void;
  setLastCheckAt: (at: number) => void;
  syncWatcher: () => void;
  onEnvironmentRemoved?: (environmentId: string) => void;
  insights: PeerInsights;
  delegations: DelegationService | null;
}

export async function dispatchPeerEnvironmentAction(
  action: PeerEnvironmentsAction,
  ctx: PeerActionDispatchContext,
): Promise<void> {
  switch (action.type) {
    case "add":
      return ctx.addEnvironment(action);
    case "addRoute":
    case "moveRoute":
    case "removeRoute": {
      const live = ctx.requireLive(action.environmentId);
      const result = routeChange(live.manager.getRoutes(), action, ctx.newId);
      if (!result.ok) throw new Error(result.message);
      live.manager.setRoutes(result.routes);
      live.stored = { ...live.stored, routes: result.routes };
      await ctx.persist();
      if (action.type === "removeRoute" && !live.manager.getActive()) await live.manager.connect();
      return;
    }
    case "reconnect": {
      const live = ctx.requireLive(action.environmentId);
      await live.manager.connect();
      ctx.afterManagerChange(live);
      ctx.setLastCheckAt(ctx.now());
      await ctx.persist();
      ctx.syncWatcher();
      return;
    }
    case "remove": {
      const live = ctx.requireLive(action.environmentId);
      ctx.removeLive(live.stored.id);
      await ctx.persist();
      ctx.syncWatcher();
      ctx.onEnvironmentRemoved?.(live.stored.id);
      return;
    }
    case "setPlacement":
      return ctx.patchEnvironment(action.environmentId, { placement: action.preference });
    case "setSourceControl":
      return ctx.patchEnvironment(action.environmentId, { sourceControl: action.level });
    case "setLinksEnabled": {
      await ctx.patchFile({ linksEnabled: action.enabled });
      ctx.syncWatcher();
      return;
    }
    case "setAutoBalance":
      return ctx.patchFile({ autoBalance: action.enabled });
    case "setLocalPlacement":
      return ctx.patchFile({ localPlacement: action.preference });
    case "setSharesSourceControl":
      return ctx.patchFile({ sharesSourceControl: action.level });
    case "setGroupLabel":
      return ctx.patchFile({
        groupLabels: await nextGroupLabels(ctx.file().groupLabels, await ctx.insights.projectGroups(), action.project, action.label),
      });
    case "delegate": {
      if (!ctx.delegations) throw new Error("Delegation is not available.");
      if (!ctx.requireLive(action.environmentId).stored.link) throw new Error("Delegate over a linked environment: link it first.");
      const { type: _type, ...input } = action;
      await ctx.delegations.delegate({ ...input, parentTaskId: input.parentTaskId ?? "settings" });
      return;
    }
    case "markDelegationDelivered":
      if (!ctx.delegations) throw new Error("Delegation is not available.");
      return ctx.delegations.markDelivered(action.id);
    case "revokeLink": {
      const live = ctx.requireLive(action.environmentId);
      await revokeLinkOn(live, ctx.request(), ctx.now());
      await ctx.persist();
      ctx.syncWatcher();
      return;
    }
    case "renewLink": {
      const live = ctx.requireLive(action.environmentId);
      await renewPeerLinkOn(live, ctx.request(), ctx.now());
      await ctx.persist();
      ctx.syncWatcher();
      return;
    }
  }
}

export { pinnedJsonRequest };
