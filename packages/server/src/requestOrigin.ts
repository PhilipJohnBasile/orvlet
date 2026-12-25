import { isLoopbackListenHost } from "./listenHost.js";

/**
 * Cross-site and DNS-rebinding guard for `/ws` and `/api/` (specs/standalone-desktop.md, local
 * server). Browsers attach `Origin` to WebSocket upgrades and cross-site requests, and a web page
 * may open `ws://127.0.0.1:<port>/ws` from any site; only a page served by this server (the same
 * host and port) may talk to it. Non-browser clients send no `Origin` and are unaffected. On a
 * loopback listener the `Host` must also name this machine, so a rebound DNS name cannot pose as it.
 */
export function isAllowedServerRequest(input: {
  origin: string | undefined;
  host: string | undefined;
  loopbackOnly: boolean;
  /** User-edited trusted origins (scheme://host[:port]); empty or absent means same-origin only. */
  trustedOrigins?: readonly string[];
}): boolean {
  const host = input.host?.trim().toLowerCase();
  if (input.loopbackOnly && host !== undefined && !isLoopbackListenHost(hostnameOf(host))) {
    return false;
  }
  const origin = input.origin?.trim();
  if (origin === undefined || origin === "") return true;
  if (host === undefined) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.host.toLowerCase() === host) return true;
    return normalizeTrustedOrigins(input.trustedOrigins ?? []).includes(parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

function hostnameOf(hostHeader: string): string {
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    return end > 0 ? hostHeader.slice(0, end + 1) : hostHeader;
  }
  const colon = hostHeader.lastIndexOf(":");
  return colon > 0 ? hostHeader.slice(0, colon) : hostHeader;
}

/** Normalizes user-entered trusted origins to lowercase `scheme://host[:port]`; invalid entries and wildcards are dropped. */
export function normalizeTrustedOrigins(entries: readonly string[]): string[] {
  const out = new Set<string>();
  for (const entry of entries) {
    try {
      const url = new URL(entry.trim());
      if ((url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "") out.add(url.origin.toLowerCase());
    } catch {
      // Ignore malformed entries.
    }
  }
  return [...out];
}
