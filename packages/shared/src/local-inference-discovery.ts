// Local inference endpoint discovery with Bonjour / DNS-SD (specs/ollama-endpoint-pools.md,
// "Discovery and enrollment"): the runtime-validated result Main returns to Settings and the
// parsers for the system `dns-sd` tool's output. Discovery only lists what the network announces;
// nothing here connects to, trusts or saves an endpoint. Announced text is untrusted display data.
import { z } from "zod";

export const LOCAL_INFERENCE_SERVICE_TYPES = ["_ollama._tcp", "_orvlet._tcp"] as const;
export type LocalInferenceServiceType = (typeof LOCAL_INFERENCE_SERVICE_TYPES)[number];
export const LOCAL_INFERENCE_DISCOVERY_MAX_CANDIDATES = 32;
export const LOCAL_INFERENCE_DISCOVERY_MAX_TXT_CHARS = 512;

export const localInferenceEndpointCandidateSchema = z
  .object({
    /** `<serviceType>/<instance>`, stable for one browse. */
    id: z.string().min(1).max(400),
    displayName: z.string().min(1).max(255),
    serviceType: z.enum(LOCAL_INFERENCE_SERVICE_TYPES),
    kind: z.enum(["ollama", "orvlet-engine"]),
    host: z.string().min(1).max(255),
    port: z.number().int().min(1).max(65_535),
    scheme: z.enum(["http", "https"]),
    /** Rebuilt from the resolved host and port with the fixed `/v1` path; never TXT text. */
    baseUrl: z.string().min(1).max(1_200),
    /** An Orvlet Engine peer needs its owner's LAN key; an Ollama instance may be keyless. */
    requiresKey: z.boolean(),
    version: z.string().max(64).optional(),
  })
  .strict();
export type LocalInferenceEndpointCandidate = z.infer<typeof localInferenceEndpointCandidateSchema>;

export const localInferenceDiscoveryResultSchema = z
  .object({
    candidates: z
      .array(localInferenceEndpointCandidateSchema)
      .max(LOCAL_INFERENCE_DISCOVERY_MAX_CANDIDATES),
    /** Missing Bonjour support is distinct from an empty browse. */
    source: z.enum(["available", "unavailable"]),
    truncated: z.boolean(),
    unresolved: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
    error: z.string().max(500).optional(),
  })
  .strict();
export type LocalInferenceDiscoveryResult = z.infer<typeof localInferenceDiscoveryResultSchema>;

export interface LocalInferenceBrowseEvent {
  readonly action: "add" | "remove";
  readonly instance: string;
  readonly serviceType: LocalInferenceServiceType;
  readonly domain: string;
}

export interface LocalInferenceResolvedService {
  readonly host: string;
  readonly port: number;
  readonly txt: Record<string, string>;
}

/**
 * Parse one `dns-sd -B <type> local.` row. The interface column is `-1` for a loopback-only
 * (`dns-sd -lo`) registration, so it is a signed number.
 */
export function parseLocalInferenceBrowseLine(line: string): LocalInferenceBrowseEvent | null {
  const match =
    /^\s*\d{1,2}:\d{2}:\d{2}\.\d+\s+(Add|Rmv)\s+\d+\s+-?\d+\s+(\S+)\s+(\S+)\s+(.+?)\s*$/u.exec(line);
  if (!match) return null;
  const serviceType = normalizeServiceType(match[3] as string);
  if (!serviceType) return null;
  const domain = sanitizeText(match[2] as string, 255);
  const instance = sanitizeText(match[4] as string, 255);
  if (!domain || domain.replace(/\.$/u, "").toLowerCase() !== "local" || !instance || instance.startsWith("-")) {
    return null;
  }
  return { action: match[1] === "Add" ? "add" : "remove", instance, serviceType, domain };
}

/** Keep currently-present instances, deduplicated in their first-seen order. */
export function collectLocalInferenceInstances(output: string): LocalInferenceBrowseEvent[] {
  const present = new Map<string, LocalInferenceBrowseEvent>();
  for (const line of output.split(/\r?\n/u)) {
    const event = parseLocalInferenceBrowseLine(line);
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

/** Parse the bounded response printed by `dns-sd -L <instance> <type> local.`. */
export function parseLocalInferenceResolveOutput(output: string): LocalInferenceResolvedService | null {
  const lines = output.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const match = /can be reached at\s+(\S+?)\.?:(\d{1,5})\b/u.exec(lines[index] as string);
    if (!match) continue;
    const host = sanitizeText(match[1] as string, 255).replace(/\.$/u, "");
    const port = Number.parseInt(match[2] as string, 10);
    if (!isDnsHost(host) || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
    const next = lines[index + 1];
    const txt =
      next !== undefined && /^\s/u.test(next) && !/can be reached at/u.test(next)
        ? parseDnsSdTxtLine(next)
        : {};
    return { host, port, txt };
  }
  return null;
}

/** DNS-SD renders TXT bytes as escaped, space-separated key/value pairs. */
export function parseDnsSdTxtLine(line: string): Record<string, string> {
  const entries: string[] = [];
  let current = "";
  const text = line.trim();
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === "\\" && index + 1 < text.length) {
      const digits = /^\d{3}/u.exec(text.slice(index + 1, index + 4));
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
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype" || Object.hasOwn(values, key)) {
      continue;
    }
    values[key] = sanitizeText(equals === -1 ? "" : entry.slice(equals + 1), LOCAL_INFERENCE_DISCOVERY_MAX_TXT_CHARS);
  }
  return values;
}

/**
 * Build a candidate from a resolved record. An Orvlet Engine advertisement must carry its fixed,
 * key-protected OpenAI API facts; an Ollama advertisement is accepted by host and port alone. The
 * endpoint is always `<scheme>://<host>:<port>/v1`; TXT text never becomes a URL or argument.
 */
export function buildLocalInferenceCandidate(input: {
  readonly event: LocalInferenceBrowseEvent;
  readonly resolved: LocalInferenceResolvedService;
}): LocalInferenceEndpointCandidate | null {
  const { event, resolved } = input;
  if (event.action !== "add" || !isDnsHost(resolved.host) || !isLocalNetworkHostName(resolved.host)) return null;
  let scheme: "http" | "https" = "http";
  let requiresKey = false;
  if (event.serviceType === "_orvlet._tcp") {
    const { txt } = resolved;
    if (txt.api !== "openai" || txt.auth !== "key" || txt.path !== "/v1" || (txt.scheme !== "http" && txt.scheme !== "https")) {
      return null;
    }
    scheme = txt.scheme;
    requiresKey = true;
  } else if (resolved.txt.scheme === "https") {
    scheme = "https";
  }
  const candidate = {
    id: `${event.serviceType}/${event.instance}`,
    displayName: event.instance,
    serviceType: event.serviceType,
    kind: event.serviceType === "_orvlet._tcp" ? "orvlet-engine" : "ollama",
    host: resolved.host,
    port: resolved.port,
    scheme,
    baseUrl: `${scheme}://${resolved.host}:${resolved.port}/v1`,
    requiresKey,
    ...(resolved.txt.version ? { version: sanitizeText(resolved.txt.version, 64) } : {}),
  };
  const parsed = localInferenceEndpointCandidateSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function localInferenceDiscoveryUnavailableResult(error: string): LocalInferenceDiscoveryResult {
  return { candidates: [], source: "unavailable", truncated: false, unresolved: 0, durationMs: 0, error };
}

function normalizeServiceType(value: string): LocalInferenceServiceType | null {
  const normalized = value.replace(/\.$/u, "").toLowerCase();
  return LOCAL_INFERENCE_SERVICE_TYPES.find((type) => type === normalized) ?? null;
}

function isDnsHost(value: string): boolean {
  if (!value || value.length > 255) return false;
  return value.split(".").every(
    (label) => label.length > 0 && label.length <= 63 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(label),
  );
}

/** A `.local` name, `localhost`, or a private/loopback IPv4 literal; public names are never endpoints. */
function isLocalNetworkHostName(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")) return true;
  const octets = lower.split(".");
  if (octets.length !== 4 || !octets.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255)) return false;
  const [a, b] = octets.map(Number) as [number, number];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
}

function sanitizeText(value: string, max: number): string {
  // Control characters and DEL are removed; discovery text is only displayed.
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/gu, "").trim().slice(0, max);
}
