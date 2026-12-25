// The hosts a paired phone may cycle to from this Mac (specs/remote-control.md, "Cycle host"):
// the saved peer environments connected right now, with the grant each host gave this Mac.
// Electron-free. This only reads the peer service's live state and relays through its existing
// pinned call; it holds no token, caches no task and opens no network path of its own.
import type { PeerEnvironmentsState } from "@orvlet/shared/peer-environments";
import type { PinnedResponse } from "./peerRoutes.js";

export interface PeerPhoneHost {
  id: string;
  name: string;
  /** The scopes the other host gave this Mac's credential, as its route probe last reported. */
  scopes: string[];
}

export interface PeerPhoneHosts {
  /** Connected saved environments, in saved order. The serving Mac itself is not listed. */
  list(): PeerPhoneHost[];
  /** One authenticated request to a saved environment over the route in use. */
  call(
    id: string,
    input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs?: number },
  ): Promise<PinnedResponse>;
}

interface PeerHostService {
  getState(): PeerEnvironmentsState;
  callEnvironment(
    id: string,
    input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs?: number },
  ): Promise<PinnedResponse>;
}

export function createPeerPhoneHosts(service: PeerHostService): PeerPhoneHosts {
  return {
    list: () =>
      service
        .getState()
        .environments.filter((environment) => environment.connected)
        .map((environment) => ({
          id: environment.id,
          name: environment.name,
          scopes: environment.routes.find((route) => route.inUse)?.grant?.scopes ?? [],
        })),
    call: (id, input) => service.callEnvironment(id, input),
  };
}
