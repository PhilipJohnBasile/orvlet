// Pure helpers for Settings → Remote control → MCP endpoint (specs/remote-mcp-oauth.md): an
// environment's MCP URL is the route this device is connected over plus `/mcp`. No route is guessed.
import { routeLabel, type PeerEnvironmentView } from "@orvlet/shared/peer-environments";

export interface RemoteMcpEndpointEntry {
  key: string;
  name: string;
  /** Null when the environment has no route in use (or this Mac's listener is off). */
  url: string | null;
}

/** `https://<host>:<port>/mcp` for a route (IPv6 hosts in brackets). */
export function remoteMcpUrlForRoute(route: { host: string; port: number }): string {
  return `https://${routeLabel(route)}/mcp`;
}

/** This Mac's listener URL (`https://address:port/`) plus `/mcp`, or null when it is not running. */
export function remoteMcpUrlFromListenerUrl(listenerUrl: string | null | undefined): string | null {
  if (!listenerUrl) return null;
  try {
    const url = new URL(listenerUrl);
    if (url.protocol !== "https:") return null;
    return `${url.origin}/mcp`;
  } catch {
    return null;
  }
}

export function remoteMcpEndpointEntries(input: {
  localName: string;
  listenerUrl: string | null | undefined;
  environments: readonly PeerEnvironmentView[];
}): RemoteMcpEndpointEntry[] {
  const entries: RemoteMcpEndpointEntry[] = [{ key: "local", name: input.localName, url: remoteMcpUrlFromListenerUrl(input.listenerUrl) }];
  for (const environment of input.environments) {
    const route = environment.routes.find((candidate) => candidate.inUse && candidate.id === environment.activeRouteId) ?? null;
    entries.push({ key: `env:${environment.id}`, name: environment.name, url: environment.connected && route ? remoteMcpUrlForRoute(route) : null });
  }
  return entries;
}

/** One approved MCP client as Settings shows it (no token, no secret). */
export interface RemoteMcpClientView {
  grantId: string;
  clientName: string;
  returnOrigin: string;
  redirectUri: string;
  approvedBy: { kind: "pairingCode" } | { kind: "browserSession"; deviceName: string };
  approvedAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  access: { mode: "read" | "supervised" | "full"; workspaces: string[]; launched: string[] };
}

/** The Settings operations, provided by the platform once wired (see the shared wiring request). */
export interface RemoteMcpClientsPort {
  listRemoteMcpClients(): Promise<RemoteMcpClientView[]>;
  setRemoteMcpClientAccess?(grantId: string, access: { mode: "read" | "supervised" | "full"; workspaces: string[] }): Promise<RemoteMcpClientView[]>;
  revokeRemoteMcpClient(grantId: string): Promise<RemoteMcpClientView[]>;
}

export function describeRemoteMcpApprover(approvedBy: RemoteMcpClientView["approvedBy"]): string {
  return approvedBy.kind === "pairingCode" ? "a pairing code" : `the paired browser “${approvedBy.deviceName}”`;
}
