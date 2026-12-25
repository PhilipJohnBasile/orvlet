/**
 * Host-header multi-name resolution for the pinned-HTTPS remote-control listener
 * (specs/peer-environments.md, "Host-header multi-name resolution").
 *
 * Accepts the bound address:port, SAN-verified certificate IPs/DNS names at the bound port,
 * Tailscale HTTPS `.ts.net`, and explicit user-configured `allowedHosts`, while preserving strict
 * anti-DNS-rebinding refusal (`421`) for unknown hosts and same-host `Origin` enforcement (`403`).
 */
import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";

const VALID_DNS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

export interface ParsedHostValue {
  /** Normalized host (IPv6 without brackets, lowercase DNS without trailing dot). */
  host: string;
  /** Explicit port if present. */
  port: number | null;
  /** Bracketed IPv6 or lowercase host, with `:port` when present. */
  formatted: string;
}

/** Formats a host and port as a canonical HTTP Host header value. */
export function formatHostWithPort(host: string, port: number): string {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  return isIP(clean) === 6 ? `[${clean}]:${port}` : `${clean}:${port}`;
}

/** Parses and validates a raw `Host` header value or allowed-host entry; returns null on malformed input. */
export function parseHostValue(raw: string | undefined): ParsedHostValue | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 260 || /[\s/\\@?#\p{Cc}*]/u.test(trimmed)) return null;

  let hostPart: string;
  let portPart: string | undefined;

  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close <= 1) return null;
    hostPart = trimmed.slice(1, close);
    const rest = trimmed.slice(close + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":")) return null;
      portPart = rest.slice(1);
    }
    if (isIP(hostPart) !== 6) return null;
  } else {
    const firstColon = trimmed.indexOf(":");
    const lastColon = trimmed.lastIndexOf(":");
    if (firstColon !== lastColon) {
      // Bare unbracketed IPv6 is invalid in Host headers, reject cleanly.
      return null;
    }
    if (firstColon >= 0) {
      hostPart = trimmed.slice(0, firstColon);
      portPart = trimmed.slice(firstColon + 1);
    } else {
      hostPart = trimmed;
    }
    hostPart = hostPart.replace(/\.$/u, "");
    if (!hostPart) return null;
    if (isIP(hostPart) !== 4 && !VALID_DNS_NAME_RE.test(hostPart)) return null;
  }

  let port: number | null = null;
  if (portPart !== undefined) {
    if (!/^\d{1,5}$/u.test(portPart)) return null;
    const numeric = Number(portPart);
    if (!Number.isInteger(numeric) || numeric < 1 || numeric > 65_535) return null;
    port = numeric;
  }

  const formattedHost = isIP(hostPart) === 6 ? `[${hostPart}]` : hostPart;
  return {
    host: hostPart,
    port,
    formatted: port !== null ? `${formattedHost}:${port}` : formattedHost,
  };
}

/** Canonical comparison key that normalizes the default port (`:443` for https, `:80` for http). */
export function canonicalHostKey(raw: string | undefined, scheme: "https" | "http" = "https"): string | null {
  const parsed = parseHostValue(raw);
  if (!parsed) return null;
  const defaultPort = scheme === "https" ? 443 : 80;
  const formattedHost = isIP(parsed.host) === 6 ? `[${parsed.host}]` : parsed.host;
  if (parsed.port === null || parsed.port === defaultPort) return formattedHost;
  return `${formattedHost}:${parsed.port}`;
}

/**
 * Extracts validated IP and DNS SAN entries from a PEM X.509 certificate.
 * Rejects wildcards (`*`) and malformed entries; returns `[]` if the certificate cannot be parsed.
 */
export function extractCertificateSanHosts(certificatePem: string | null | undefined): string[] {
  if (!certificatePem) return [];
  let san: string | undefined;
  try {
    san = new X509Certificate(certificatePem).subjectAltName;
  } catch {
    return [];
  }
  if (!san) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  for (const part of san.split(",")) {
    const trimmed = part.trim();
    let candidate: string | null = null;
    if (trimmed.startsWith("DNS:")) {
      candidate = trimmed.slice(4).trim().toLowerCase().replace(/\.$/u, "");
      if (!candidate || candidate.includes("*") || !VALID_DNS_NAME_RE.test(candidate)) candidate = null;
    } else if (trimmed.startsWith("IP Address:")) {
      candidate = trimmed.slice("IP Address:".length).trim().toLowerCase();
      if (!candidate || isIP(candidate) === 0) candidate = null;
    }
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      results.push(candidate);
    }
  }
  return results;
}

/**
 * Builds the exact list of accepted `Host` values for a running listener:
 * 1. `expectedHost` (listener's bound address:port)
 * 2. SAN-verified certificate IPs/DNS names at the listener's bound port
 * 3. `extraHost` (e.g. Tailscale HTTPS `.ts.net`)
 * 4. Explicit `allowedHosts` configured by the user (bare names also match `:boundPort`)
 */
export function resolveAllowedHostsForListener(input: {
  expectedHost: string;
  boundPort: number;
  certificatePem?: string | null | undefined;
  extraHost?: string | null | undefined;
  allowedHosts?: readonly string[] | undefined;
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | null | undefined) => {
    const key = canonicalHostKey(value ?? undefined, "https");
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(key);
  };

  add(input.expectedHost);

  for (const sanHost of extractCertificateSanHosts(input.certificatePem)) {
    add(formatHostWithPort(sanHost, input.boundPort));
  }

  if (input.extraHost) {
    add(input.extraHost);
  }

  for (const entry of input.allowedHosts ?? []) {
    const parsed = parseHostValue(entry);
    if (!parsed) continue;
    add(parsed.formatted);
    if (parsed.port === null) {
      add(formatHostWithPort(parsed.host, input.boundPort));
    }
  }

  return out;
}

/** Returns the canonical host key if `requestHost` matches one of `allowed`, or null (`421`). */
export function matchAllowedHost(
  requestHost: string | undefined,
  allowed: readonly string[],
  scheme: "https" | "http" = "https",
): string | null {
  const key = canonicalHostKey(requestHost, scheme);
  if (!key) return null;
  for (const candidate of allowed) {
    const candidateKey = canonicalHostKey(candidate, scheme);
    if (candidateKey && candidateKey === key) return key;
  }
  return null;
}

/** Checks whether an `Origin` header matches the exact host the request arrived on (same scheme + host). */
export function originMatchesRequestHost(
  origin: string | undefined,
  requestHost: string | undefined,
  scheme: "https" | "http" = "https",
): boolean {
  if (origin === undefined || origin.trim() === "") return true;
  const hostKey = canonicalHostKey(requestHost, scheme);
  if (!hostKey) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== `${scheme}:`) return false;
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return false;
  const originHostKey = canonicalHostKey(parsed.host, scheme);
  return originHostKey !== null && originHostKey === hostKey;
}
