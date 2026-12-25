import { isIP } from "node:net";
import { normalizeNetworkHost } from "@orvlet/shared/command-sandbox";

const HOP_BY_HOP_HEADERS = new Set([
  "proxy-authorization",
  "proxy-connection",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
]);

export interface ParsedProxyRequestHead {
  method: string;
  target: string;
  version: string;
  /** Header lines as received, without the request line. */
  headerLines: string[];
}

/** Parses the request line and header lines of a proxy request (the text before CRLF CRLF). */
export function parseProxyRequestHead(head: string): ParsedProxyRequestHead | undefined {
  const lines = head.split("\r\n");
  const requestLine = lines.shift() ?? "";
  const match = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/u.exec(requestLine);
  if (!match) return undefined;
  const headerLines = lines.filter((line) => line.length > 0);
  if (headerLines.some((line) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+:/u.test(line))) return undefined;
  return { method: match[1]!, target: match[2]!, version: match[3]!, headerLines };
}

export function proxyHeaderValue(headerLines: readonly string[], name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (line.slice(0, colon).trim().toLowerCase() === wanted) return line.slice(colon + 1).trim();
  }
  return undefined;
}

export interface ProxyTarget {
  host: string;
  port: number;
  /** Origin-form path for a forwarded HTTP request; absent for CONNECT. */
  path?: string;
}

/**
 * Destination of a proxy request: `CONNECT host:port` (authority form, port required) or an
 * absolute `http://` URL. Returns undefined for anything else, including `https://` absolute form
 * (clients use CONNECT for HTTPS) and hosts that are not plain names or IP literals.
 */
export function parseProxyTarget(method: string, target: string): ProxyTarget | undefined {
  if (method === "CONNECT") {
    const match = /^(\[[0-9A-Fa-f:.]+\]|[^:[\]/@\s]+):(\d{1,5})$/u.exec(target);
    if (!match) return undefined;
    const host = normalizeNetworkHost(match[1]!);
    const port = Number(match[2]);
    if (!host || !validPort(port)) return undefined;
    return { host, port };
  }
  if (!target.toLowerCase().startsWith("http://")) return undefined;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" || url.username || url.password) return undefined;
  const host = normalizeNetworkHost(url.hostname);
  const port = url.port ? Number(url.port) : 80;
  if (!host || !validPort(port)) return undefined;
  return { host, port, path: `${url.pathname}${url.search}` || "/" };
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

/** Password from `Proxy-Authorization: Basic …`, or undefined. */
export function proxyCredentialFromHeaders(headerLines: readonly string[]): string | undefined {
  const value = proxyHeaderValue(headerLines, "proxy-authorization");
  const match = value ? /^Basic\s+([A-Za-z0-9+/=]+)$/iu.exec(value) : null;
  if (!match) return undefined;
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon >= 0 ? decoded.slice(colon + 1) : undefined;
}

/**
 * True for addresses that are not on the public internet: unspecified, loopback, private (RFC
 * 1918), carrier-grade NAT, link-local, benchmarking, multicast and reserved IPv4 ranges, and the
 * IPv6 loopback, unique-local, link-local and multicast ranges (IPv4-mapped addresses are checked
 * as IPv4).
 */
export function isLocalOrPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isLocalIpv4(address);
  if (family !== 6) return true;
  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(lower);
  if (mapped) return isLocalIpv4(mapped[1]!);
  if (lower === "::" || lower === "::1") return true;
  const first = Number.parseInt(lower.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

function isLocalIpv4(address: string): boolean {
  const [a = 0, b = 0] = address.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Request head sent upstream: origin-form target, no proxy credentials, one request only. */
export function forwardedHead(parsed: ParsedProxyRequestHead, target: ProxyTarget): string {
  const lines = [`${parsed.method} ${target.path ?? "/"} ${parsed.version}`];
  let hasHost = false;
  for (const line of parsed.headerLines) {
    const name = line.slice(0, line.indexOf(":")).trim().toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(name)) continue;
    if (name === "host") hasHost = true;
    lines.push(line);
  }
  if (!hasHost) {
    const host = target.host.includes(":") ? `[${target.host}]` : target.host;
    lines.push(`Host: ${target.port === 80 ? host : `${host}:${target.port}`}`);
  }
  lines.push("Connection: close");
  return `${lines.join("\r\n")}\r\n\r\n`;
}
