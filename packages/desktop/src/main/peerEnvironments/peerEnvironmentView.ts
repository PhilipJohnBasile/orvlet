// The Settings view of saved environments (specs/peer-environments.md): routes with the one In use and
// its permissions, link state and choices. Pure; built from what the service holds.
import {
  linkState,
  resolveLinkExpiresAt,
  type PeerEnvironmentView,
  type PeerEnvironmentsState,
} from "@orvlet/shared/peer-environments";
import type { PeerEnvironmentFile, StoredEnvironment } from "./peerEnvironmentStore.js";
import type { RouteManager } from "./peerRoutes.js";

export interface LiveEnvironment {
  stored: StoredEnvironment;
  manager: RouteManager;
  hostName: string | null;
  error: string | null;
}

export function buildPeerState(
  live: readonly LiveEnvironment[],
  file: PeerEnvironmentFile,
  now: number,
  lastCheckAt: number | null,
): PeerEnvironmentsState {
  const environments: PeerEnvironmentView[] = live.map((entry) => {
    const active = entry.manager.getActive();
    const status = entry.manager.status();
    const link = entry.stored.link;
    return {
      id: entry.stored.id,
      name: entry.stored.name,
      hostName: entry.hostName,
      fingerprint: entry.stored.fingerprint,
      pairedAt: entry.stored.pairedAt,
      routes: entry.manager.getRoutes().map((route) => {
        const view = status.find((candidate) => candidate.routeId === route.id);
        return { ...route, inUse: view?.inUse ?? false, ...(view?.grant ? { grant: view.grant } : {}) };
      }),
      activeRouteId: active?.routeId ?? null,
      connected: active !== null,
      error: entry.error,
      link: link
        ? {
            access: link.access,
            state: linkState(link, now),
            createdAt: link.createdAt,
            expiresAt: resolveLinkExpiresAt(link),
            ...(link.maxExpiresAt !== undefined ? { maxExpiresAt: link.maxExpiresAt } : {}),
            ...(link.renewedAt !== undefined ? { renewedAt: link.renewedAt } : {}),
            ...(link.revokedAt ? { revokedAt: link.revokedAt } : {}),
          }
        : null,
      placement: entry.stored.placement,
      sourceControl: entry.stored.sourceControl,
    };
  });
  return {
    environments,
    linksEnabled: file.linksEnabled,
    autoBalance: file.autoBalance,
    localPlacement: file.localPlacement,
    sharesSourceControl: file.sharesSourceControl,
    groupLabels: file.groupLabels,
    lastCheckAt,
  };
}
