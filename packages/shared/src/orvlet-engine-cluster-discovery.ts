import { z } from "zod";

/** A single user-triggered peer-discovery result; it contains no credentials. */
export const ORVLET_ENGINE_CLUSTER_DISCOVERY_MAX_PEERS = 32;
export const ORVLET_ENGINE_CLUSTER_TXT_MAX_CHARS = 512;

export const orvletEngineBonjourPeerSchema = z
  .object({
    id: z.string().min(1).max(400),
    displayName: z.string().min(1).max(255),
    host: z.string().min(1).max(255),
    port: z.number().int().min(1).max(65_535),
    scheme: z.enum(["http", "https"]),
    baseUrl: z.string().min(1).max(1_200),
    version: z.string().max(64).optional(),
  })
  .strict();
export type OrvletEngineBonjourPeer = z.infer<typeof orvletEngineBonjourPeerSchema>;

export const orvletEngineTailscalePeerSchema = z
  .object({
    id: z.string().min(1).max(320),
    displayName: z.string().min(1).max(255),
    dnsName: z.string().min(1).max(255),
    address: z.string().refine(isTailscaleIpv4),
  })
  .strict();
export type OrvletEngineTailscalePeer = z.infer<typeof orvletEngineTailscalePeerSchema>;

export const orvletEngineClusterDiscoveryResultSchema = z
  .object({
    bonjourPeers: z
      .array(orvletEngineBonjourPeerSchema)
      .max(ORVLET_ENGINE_CLUSTER_DISCOVERY_MAX_PEERS),
    tailscalePeers: z
      .array(orvletEngineTailscalePeerSchema)
      .max(ORVLET_ENGINE_CLUSTER_DISCOVERY_MAX_PEERS),
    sources: z
      .object({
        bonjour: z.enum(["available", "unavailable"]),
        tailscale: z.enum(["available", "unavailable"]),
      })
      .strict(),
    truncated: z.boolean(),
    unresolved: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
    errors: z
      .object({
        bonjour: z.string().max(500).optional(),
        tailscale: z.string().max(500).optional(),
      })
      .strict(),
  })
  .strict();
export type OrvletEngineClusterDiscoveryResult = z.infer<
  typeof orvletEngineClusterDiscoveryResultSchema
>;

/** `_orvlet._tcp` is the key-protected HTTP API; `_orvlet-cluster._tcp` is a GGUF cluster worker. */
export type OrvletDnsSdServiceType = "_orvlet._tcp" | "_orvlet-cluster._tcp";
export const ORVLET_CLUSTER_WORKER_SERVICE_TYPE = "_orvlet-cluster._tcp" as const;

export interface DnsSdBrowseEvent {
  action: "add" | "remove";
  instance: string;
  serviceType: OrvletDnsSdServiceType;
  domain: string;
}

export interface DnsSdResolvedService {
  host: string;
  port: number;
  txt: Record<string, string>;
}

/** Parse one `dns-sd -B <type> local.` row of the expected service type. */
export function parseOrvletDnsSdBrowseLine(
  line: string,
  serviceType: OrvletDnsSdServiceType = "_orvlet._tcp",
): DnsSdBrowseEvent | null {
  // The interface column is a number; a local-only browse (`dns-sd -lo`) prints -1 there.
  const match =
    /^\s*\d{1,2}:\d{2}:\d{2}\.\d+\s+(Add|Rmv)\s+\d+\s+-?\d+\s+(\S+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
  if (!match || normalizeServiceType(match[3] as string) !== serviceType) return null;
  const instance = sanitizeText(match[4] as string, 255);
  const domain = sanitizeText(match[2] as string, 255);
  if (
    !instance ||
    instance.startsWith("-") ||
    !domain ||
    domain.replace(/\.$/, "").toLowerCase() !== "local"
  )
    return null;
  return {
    action: match[1] === "Add" ? "add" : "remove",
    instance,
    serviceType,
    domain,
  };
}

/** Keep currently-present instances, deduplicated in their first-seen order. */
export function collectOrvletDnsSdInstances(
  output: string,
  serviceType: OrvletDnsSdServiceType = "_orvlet._tcp",
): DnsSdBrowseEvent[] {
  const present = new Map<string, DnsSdBrowseEvent>();
  for (const line of output.split(/\r?\n/)) {
    const event = parseOrvletDnsSdBrowseLine(line, serviceType);
    if (!event) continue;
    const key = `${event.serviceType}/${event.instance}`;
    if (event.action === "add") {
      if (!present.has(key)) present.set(key, event);
    } else {
      present.delete(key);
    }
  }
  return [...present.values()];
}

/** Parse the bounded response printed by `dns-sd -L <instance> _orvlet._tcp local.`. */
export function parseOrvletDnsSdResolveOutput(output: string): DnsSdResolvedService | null {
  const lines = output.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const match = /can be reached at\s+(\S+?)\.?:(\d{1,5})\b/.exec(lines[index] as string);
    if (!match) continue;
    const host = sanitizeText(match[1] as string, 255).replace(/\.$/, "");
    const port = Number.parseInt(match[2] as string, 10);
    if (!isDnsHost(host) || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
    const next = lines[index + 1];
    const txt =
      next !== undefined && /^\s/.test(next) && !/can be reached at/.test(next)
        ? parseOrvletDnsSdTxtLine(next)
        : {};
    return { host, port, txt };
  }
  return null;
}

/** DNS-SD renders TXT bytes as escaped, space-separated key/value pairs. */
export function parseOrvletDnsSdTxtLine(line: string): Record<string, string> {
  const entries: string[] = [];
  let current = "";
  const text = line.trim();
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === "\\" && index + 1 < text.length) {
      const digits = /^\d{3}/.exec(text.slice(index + 1, index + 4));
      if (digits) {
        current += String.fromCharCode(Number.parseInt(digits[0], 10) & 0xff);
        index += 3;
      } else {
        current += text[index + 1];
        index += 1;
      }
    } else if (char === " ") {
      if (current) entries.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current) entries.push(current);
  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const entry of entries.slice(0, 32)) {
    const equals = entry.indexOf("=");
    const key = sanitizeText(equals === -1 ? entry : entry.slice(0, equals), 64).toLowerCase();
    if (
      !key ||
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype" ||
      Object.hasOwn(values, key)
    )
      continue;
    values[key] = sanitizeText(
      equals === -1 ? "" : entry.slice(equals + 1),
      ORVLET_ENGINE_CLUSTER_TXT_MAX_CHARS,
    );
  }
  return values;
}

/** Build a peer only from Orvlet's fixed, key-protected HTTP API advertisement. */
export function buildOrvletBonjourPeer(input: {
  event: DnsSdBrowseEvent;
  resolved: DnsSdResolvedService;
}): OrvletEngineBonjourPeer | null {
  const { event, resolved } = input;
  const { txt } = resolved;
  if (
    txt.api !== "openai" ||
    txt.auth !== "key" ||
    txt.path !== "/v1" ||
    (txt.scheme !== "http" && txt.scheme !== "https")
  )
    return null;
  if (!isDnsHost(resolved.host)) return null;
  const baseUrl = `${txt.scheme}://${resolved.host}:${resolved.port}/v1`;
  const candidate = {
    id: `${event.serviceType}/${event.instance}`,
    displayName: event.instance,
    host: resolved.host,
    port: resolved.port,
    scheme: txt.scheme,
    baseUrl,
    ...(txt.version ? { version: sanitizeText(txt.version, 64) } : {}),
  };
  const parsed = orvletEngineBonjourPeerSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * A GGUF cluster worker advertised as `_orvlet-cluster._tcp` (row 583). Only public facts: the
 * pairing key is never in Bonjour, so a discovered worker can fill a cluster load's peer list but
 * never authorizes one. `address` is the worker's own listen address from its record; the TLS PSK
 * handshake, not the record, proves the peer.
 */
export const orvletEngineClusterWorkerSchema = z
  .object({
    id: z.string().min(1).max(400),
    displayName: z.string().min(1).max(63),
    host: z.string().min(1).max(255),
    address: z.string().min(7).max(15),
    port: z.number().int().min(1024).max(65_535),
    identity: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u),
  })
  .strict();
export type OrvletEngineClusterWorker = z.infer<typeof orvletEngineClusterWorkerSchema>;

export const orvletEngineClusterWorkerDiscoveryResultSchema = z
  .object({
    workers: z.array(orvletEngineClusterWorkerSchema).max(ORVLET_ENGINE_CLUSTER_DISCOVERY_MAX_PEERS),
    source: z.enum(["available", "unavailable"]),
    localOnly: z.boolean(),
    truncated: z.boolean(),
    unresolved: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
    error: z.string().max(500).optional(),
  })
  .strict();
export type OrvletEngineClusterWorkerDiscoveryResult = z.infer<
  typeof orvletEngineClusterWorkerDiscoveryResultSchema
>;

/**
 * The address rule of a cluster node (the Engine enforces the same rule again): RFC 1918,
 * IPv4 link-local or Tailscale, and 127.0.0.1 only for the explicit local-only test browse.
 */
export function isOrvletClusterNodeIpv4(value: string, allowLoopback = false): boolean {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255))
    return false;
  const [first, second] = parts.map(Number) as [number, number, number, number];
  if (allowLoopback && value === "127.0.0.1") return true;
  if (first === 10 || (first === 169 && second === 254) || (first === 192 && second === 168)) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  return first === 100 && second >= 64 && second <= 127;
}

/** Build a cluster worker only from the fixed record `cluster-worker --advertise` publishes. */
export function buildOrvletClusterWorker(input: {
  event: DnsSdBrowseEvent;
  resolved: DnsSdResolvedService;
  allowLoopback?: boolean;
}): OrvletEngineClusterWorker | null {
  const { event, resolved } = input;
  const { txt } = resolved;
  if (event.serviceType !== ORVLET_CLUSTER_WORKER_SERVICE_TYPE) return null;
  if (txt.proto !== "llama-rpc" || txt.auth !== "tls-psk" || txt.v !== "1") return null;
  const address = txt.addr ?? "";
  if (!isOrvletClusterNodeIpv4(address, input.allowLoopback === true)) return null;
  if (!isDnsHost(resolved.host)) return null;
  const parsed = orvletEngineClusterWorkerSchema.safeParse({
    id: `${event.serviceType}/${event.instance}`,
    displayName: event.instance,
    host: resolved.host,
    address,
    port: resolved.port,
    identity: txt.identity ?? "",
  });
  return parsed.success ? parsed.data : null;
}

/** A node id for a cluster load: lowercase letters, digits and dashes, unique within the load. */
export function orvletClusterNodeIdFor(worker: OrvletEngineClusterWorker, index: number): string {
  const slug = worker.displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return `${slug || "worker"}-${index + 1}`;
}

/**
 * The `cluster` parameter of an Engine `load` for user-selected discovered workers and the pairing
 * key the user supplied. Every worker must share the load's pairing identity; discovery never
 * supplies a key.
 */
export function buildOrvletClusterLoadFromWorkers(
  workers: readonly OrvletEngineClusterWorker[],
  pskKey: string,
): { peers: Array<{ id: string; address: string; port: number }>; pskIdentity: string; pskKey: string } {
  if (workers.length < 1 || workers.length > 7)
    throw new Error("A cluster load names 1 to 7 paired workers.");
  if (!/^[0-9a-f]{64}$/u.test(pskKey))
    throw new Error("A cluster pairing key must contain 64 lowercase hexadecimal characters.");
  const identity = workers[0]!.identity;
  if (workers.some((worker) => worker.identity !== identity))
    throw new Error("Every selected worker must use the same pairing identity.");
  const endpoints = new Set(workers.map((worker) => `${worker.address}:${worker.port}`));
  if (endpoints.size !== workers.length) throw new Error("Cluster workers must use unique network endpoints.");
  return {
    peers: workers.map((worker, index) => ({
      id: orvletClusterNodeIdFor(worker, index),
      address: worker.address,
      port: worker.port,
    })),
    pskIdentity: identity,
    pskKey,
  };
}

/** Read only safe peer identities from `tailscale status --json`; never returns tailnet-wide metadata. */
export function parseTailscaleStatusPeers(
  output: string,
  ownAddresses: readonly string[] = [],
): OrvletEngineTailscalePeer[] {
  let value: unknown;
  try {
    value = JSON.parse(output) as unknown;
  } catch {
    return [];
  }
  if (!isRecord(value) || !isRecord(value.Peer)) return [];
  const selfId = isRecord(value.Self) && typeof value.Self.ID === "string" ? value.Self.ID : null;
  const own = new Set(ownAddresses);
  const peers: OrvletEngineTailscalePeer[] = [];
  const seen = new Set<string>();
  for (const [id, item] of Object.entries(value.Peer)) {
    if (!isRecord(item) || item.Online !== true || id === selfId) continue;
    const addresses = Array.isArray(item.TailscaleIPs) ? item.TailscaleIPs : [];
    const address = addresses.find(
      (entry): entry is string => typeof entry === "string" && isTailscaleIpv4(entry),
    );
    if (!address || own.has(address) || seen.has(address)) continue;
    const rawDnsName = typeof item.DNSName === "string" ? item.DNSName.replace(/\.$/, "") : "";
    const rawHostName = typeof item.HostName === "string" ? item.HostName : "";
    const dnsName = sanitizeText(rawDnsName, 255);
    const displayName = sanitizeText(rawHostName || dnsName, 255);
    if (!dnsName || !isDnsHost(dnsName) || !displayName) continue;
    const candidate = { id: `${sanitizeText(id, 200)}/${address}`, displayName, dnsName, address };
    const parsed = orvletEngineTailscalePeerSchema.safeParse(candidate);
    if (!parsed.success) continue;
    peers.push(parsed.data);
    seen.add(address);
    if (peers.length >= ORVLET_ENGINE_CLUSTER_DISCOVERY_MAX_PEERS) break;
  }
  return peers;
}

export function isTailscaleIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255))
    return false;
  const [first, second] = parts.map(Number);
  return first === 100 && second !== undefined && second >= 64 && second <= 127;
}

function normalizeServiceType(value: string): OrvletDnsSdServiceType | null {
  const normalized = value.replace(/\.$/, "").toLowerCase();
  return normalized === "_orvlet._tcp" || normalized === "_orvlet-cluster._tcp" ? normalized : null;
}

function isDnsHost(value: string): boolean {
  if (!value || value.length > 255) return false;
  const labels = value.split(".");
  return labels.every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeText(value: string, max: number): string {
  // Control characters and DEL are removed; discovery text is only displayed.
  // eslint-disable-next-line no-control-regex
  const sanitized = value.replace(/[\u0000-\u001f\u007f]/g, "");
  return sanitized.trim().slice(0, max);
}
