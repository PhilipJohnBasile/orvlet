// Which addresses remote control may listen on, and the Host / Origin checks of every request
// (specs/remote-control.md, "Off by default" and "Request checks"). Pure.
import { isIP } from "node:net";
import type { RemoteControlInterfaceKind, RemoteControlInterfaceOption } from "@orvlet/shared";
import { matchAllowedHost, originMatchesRequestHost } from "./peerHostResolution.js";

export type RemoteAddressClass = RemoteControlInterfaceKind | "public" | "wildcard" | "invalid";

interface NetworkInterfaceInfoLike {
  address: string;
  family: string | number;
  internal: boolean;
}

function ipv4Octets(address: string): number[] | null {
  if (isIP(address) !== 4) return null;
  return address.split(".").map((part) => Number(part));
}

/** Expands an IPv6 address to its eight 16-bit groups, or null. */
function ipv6Groups(address: string): number[] | null {
  if (isIP(address) !== 6 || address.includes("%") || address.includes(".")) return null;
  const [head, tail] = address.split("::") as [string, string | undefined];
  const parse = (part: string) => (part ? part.split(":").map((group) => parseInt(group, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? left.length !== 8 : missing < 0) return null;
  return [...left, ...Array.from({ length: tail === undefined ? 0 : missing }, () => 0), ...right];
}

const NETBIRD_INTERFACE_PATTERN = /^(?:wt\d+|netbird\d*|nb[-_a-z0-9]*)$/iu;

/** True when an OS interface name belongs to a NetBird WireGuard mesh adapter (row #3404). */
export function isNetBirdInterfaceName(interfaceName?: string): boolean {
  return Boolean(interfaceName && NETBIRD_INTERFACE_PATTERN.test(interfaceName.trim()));
}

/** Classifies an address a listener could bind. Wildcards and public addresses are never allowed. */
export function classifyRemoteAddress(raw: string, interfaceName?: string): RemoteAddressClass {
  const address = raw.trim().toLowerCase();
  const netbirdInterface = isNetBirdInterfaceName(interfaceName);
  const octets = ipv4Octets(address);
  if (octets) {
    const [a = 0, b = 0] = octets;
    if (octets.every((octet) => octet === 0)) return "wildcard";
    if (a === 127) return "loopback";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "lan";
    if (a === 169 && b === 254) return "lan";
    if (a === 100 && b >= 64 && b <= 127) return netbirdInterface ? "netbird" : "tailscale";
    return "public";
  }
  const groups = ipv6Groups(address);
  if (!groups) return "invalid";
  if (groups.every((group) => group === 0)) return "wildcard";
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return "loopback";
  const first = groups[0] ?? 0;
  if (first === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0) return "tailscale";
  // Link-local IPv6 needs an interface scope to bind; it is not offered.
  if ((first & 0xffc0) === 0xfe80) return "invalid";
  if ((first & 0xfe00) === 0xfc00) return netbirdInterface ? "netbird" : "lan";
  return "public";
}

/** The addresses of this Mac that remote control may use, in a stable order. */
export function listRemoteControlInterfaces(
  interfaces: Record<string, NetworkInterfaceInfoLike[] | undefined>,
): RemoteControlInterfaceOption[] {
  const options: RemoteControlInterfaceOption[] = [];
  const seen = new Set<string>();
  for (const [interfaceName, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      const address = entry.address.trim().toLowerCase();
      const kind = classifyRemoteAddress(address, interfaceName);
      if (kind !== "lan" && kind !== "tailscale" && kind !== "netbird" && kind !== "loopback") continue;
      if (seen.has(address)) continue;
      seen.add(address);
      options.push({ kind, address, interfaceName });
    }
  }
  const order: Record<string, number> = { lan: 0, tailscale: 1, netbird: 2, loopback: 3 };
  return options.sort(
    (left, right) =>
      (order[left.kind] ?? 4) - (order[right.kind] ?? 4) ||
      Number(isIP(left.address) === 6) - Number(isIP(right.address) === 6) ||
      left.address.localeCompare(right.address),
  );
}

export type ListenAddressResolution =
  | { ok: true; address: string; kind: RemoteControlInterfaceKind }
  | { ok: false; error: string };

/** The chosen address, only when it is one of this Mac's allowed addresses right now. */
export function resolveRemoteControlListenAddress(
  requested: string | null,
  available: readonly RemoteControlInterfaceOption[],
): ListenAddressResolution {
  const address = requested?.trim().toLowerCase().replace(/^\[(.*)\]$/u, "$1") ?? "";
  if (!address) return { ok: false, error: "Choose the network address to listen on." };
  const kind = classifyRemoteAddress(address);
  if (kind === "wildcard") {
    return { ok: false, error: "Listening on every network interface is not allowed. Choose one address." };
  }
  if (kind === "public") {
    return { ok: false, error: "Public addresses are not allowed. Choose a local network, Tailscale, or NetBird address." };
  }
  if (kind === "invalid") return { ok: false, error: "That is not a usable IP address." };
  const match = available.find((option) => option.address === address);
  if (!match) return { ok: false, error: "The selected address is no longer available on this Mac." };
  return { ok: true, address, kind: match.kind };
}

/** The `Host` header value a browser sends for this listener. */
export function formatRemoteControlHost(address: string, port: number): string {
  return isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`;
}

export function formatRemoteControlUrl(address: string, port: number): string {
  return `https://${formatRemoteControlHost(address, port)}/`;
}

export type RequestHeaderCheck = { ok: true } | { ok: false; status: 403 | 421 };

/**
 * `Host` must name exactly this listener (DNS rebinding), `Origin` when present must be this same
 * https origin, and `Sec-Fetch-Site` when present must be same-origin or none (cross-site pages),
 * except for a top-level page navigation: Safari loads the page from its certificate warning
 * ("Visit Website") as a cross-site navigation (specs/remote-control.md, "Request checks").
 */
export function checkRemoteControlRequestHeaders(input: {
  expectedHost: string;
  host: string | undefined;
  origin: string | undefined;
  secFetchSite: string | undefined;
  method?: string | undefined;
  path?: string | undefined;
  secFetchMode?: string | undefined;
  secFetchDest?: string | undefined;
  /** The listener's scheme; remote control and collab use https, the read-only task link uses loopback http. */
  scheme?: "https" | "http" | undefined;
  /** Other exact names this listener answers to (SAN-verified names, Tailscale HTTPS, configured allowedHosts). */
  extraHosts?: readonly string[] | undefined;
}): RequestHeaderCheck {
  const scheme = input.scheme ?? "https";
  const allowed = [input.expectedHost, ...(input.extraHosts ?? [])];
  const matchedHost = matchAllowedHost(input.host, allowed, scheme);
  if (!matchedHost) {
    return { ok: false, status: 421 };
  }
  const origin = input.origin?.trim();
  if (origin !== undefined && origin !== "") {
    // The origin must be the host the request itself arrived on, never another allowed name.
    if (!originMatchesRequestHost(origin, matchedHost, scheme)) {
      return { ok: false, status: 403 };
    }
  }
  const site = input.secFetchSite?.trim().toLowerCase();
  if (site !== undefined && site !== "" && site !== "same-origin" && site !== "none") {
    if ((site === "cross-site" || site === "same-site") && isTopLevelPageNavigation(input)) return { ok: true };
    return { ok: false, status: 403 };
  }
  return { ok: true };
}

/** A GET navigation of the whole tab to a page path, never to the API, and without an Origin. */
function isTopLevelPageNavigation(input: {
  origin: string | undefined;
  method?: string | undefined;
  path?: string | undefined;
  secFetchMode?: string | undefined;
  secFetchDest?: string | undefined;
}): boolean {
  if (input.origin !== undefined && input.origin.trim() !== "") return false;
  if (input.method?.toUpperCase() !== "GET") return false;
  if (input.secFetchMode?.trim().toLowerCase() !== "navigate") return false;
  if (input.secFetchDest?.trim().toLowerCase() !== "document") return false;
  const path = input.path ?? "";
  return path.startsWith("/") && !path.toLowerCase().startsWith("/api/") && path.toLowerCase() !== "/api";
}
