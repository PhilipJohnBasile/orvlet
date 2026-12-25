import { isIP } from "node:net";

/** Address the self-hosted web server binds when no host is configured: this machine only. */
export const DEFAULT_SERVER_LISTEN_HOST = "127.0.0.1";

export interface ServerListenHostResolution {
  host: string;
  /** False when the address is reachable only from this machine. */
  exposed: boolean;
}

/** Whether a listen address accepts connections only from this machine. */
export function isLoopbackListenHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return true;
  }
  if (normalized === "::1") {
    return true;
  }
  const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
  return isIP(ipv4) === 4 && ipv4.startsWith("127.");
}

/**
 * Resolves the listen address. `ORVLET_SERVER_HOST` wins, then `HOST`; without either the server
 * stays on loopback. Any other interface (a LAN address, `0.0.0.0`, `::`) is an explicit opt-in.
 */
export function resolveServerListenHost(
  env: Readonly<Record<string, string | undefined>>,
  explicitHost?: string,
): ServerListenHostResolution {
  const host =
    explicitHost?.trim() ||
    env["ORVLET_SERVER_HOST"]?.trim() ||
    env["HOST"]?.trim() ||
    DEFAULT_SERVER_LISTEN_HOST;
  return { host, exposed: !isLoopbackListenHost(host) };
}

/** English warning printed when the server binds an address other devices can reach. */
export function formatExposedListenHostWarning(host: string, authRequired: boolean): string {
  const scope =
    host === "0.0.0.0" || host === "::" ? "every network interface" : `the address ${host}`;
  const auth = authRequired
    ? "A token is required for /ws and /api/."
    : "No token is required (ORVLET_SERVER_AUTH_TOKEN is not set), so anyone who can reach this address can use your workspace.";
  return `Warning: the Orvlet server is listening on ${scope}, so other devices on the network can reach it. ${auth} Set ORVLET_SERVER_HOST=127.0.0.1 to keep it on this machine.`;
}
