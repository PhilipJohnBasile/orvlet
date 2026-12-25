// Web domain policy (specs/web-domain-policy.md): the user's global and per-project allow and block
// lists for WebFetch, WebSearch results and Browser Use navigation. Pure: pattern normalization,
// file validation and the decision for one URL. Reading the files is the caller's job.
import { urlCarriesCredential } from "./restricted-profile-url.js";

export const WEB_DOMAIN_POLICY_VERSION = 1;
export const WEB_DOMAIN_POLICY_FILE_NAME = "web-domains.json";
export const WEB_DOMAIN_POLICY_MAX_PATTERNS = 500;
const MAX_PATTERN_CHARS = 253;

/** `restricted`: the restricted profile's layer (specs/restricted-profile.md). */
export type WebDomainPolicyScope = "global" | "project" | "restricted";

export interface WebDomainPolicyLists {
  allowedDomains: string[];
  blockedDomains: string[];
  /**
   * Fetch only seen URLs (specs/web-domain-policy.md, "Fetch only seen URLs"): WebFetch opens only
   * an address that already appeared in the task. Absent means the default (on only for
   * unattended runs); only the global file's `false` turns that default off.
   */
  fetchOnlySeenUrls?: boolean;
}

export interface WebDomainPolicyLayer extends WebDomainPolicyLists {
  scope: WebDomainPolicyScope;
  /**
   * The allow list is exhaustive even when empty: a host it does not name is refused (the
   * restricted profile's web exceptions). Ordinary layers treat an empty list as "no list".
   */
  exclusive?: boolean;
}

/** The lists that apply to one call; `invalid` makes every request fail closed. */
export interface WebDomainPolicy {
  layers: WebDomainPolicyLayer[];
  invalid?: { path: string; reason: string };
}

export type WebDomainPolicyDecision =
  | { allowed: true }
  | { allowed: false; host: string; message: string };

export const EMPTY_WEB_DOMAIN_POLICY: WebDomainPolicy = { layers: [] };

type ParsedPattern =
  | { kind: "domain"; host: string; subdomainsOnly: boolean }
  | { kind: "ip"; host: string };

/** Hostname of a URL as the WHATWG parser normalizes it (IDN, IPv4 forms), without a trailing dot. */
export function webPolicyHostOf(url: string | URL): string | null {
  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  const trimmed = host.endsWith(".") ? host.slice(0, -1) : host;
  return trimmed.length > 0 ? trimmed : null;
}

function isIpHost(host: string): boolean {
  if (host.startsWith("[") && host.endsWith("]")) return true;
  // The URL parser has already turned every IPv4 spelling into dotted decimal.
  return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host);
}

/**
 * Normalizes one pattern: scheme, user information, port, path and a trailing dot are removed, IDN
 * becomes punycode, IP addresses take their canonical form. Returns an English error for input that
 * is not a host pattern.
 */
export function normalizeWebDomainPattern(raw: string): { ok: true; pattern: string } | { ok: false; error: string } {
  const parsed = parseWebDomainPattern(raw);
  if ("error" in parsed) return { ok: false, error: parsed.error };
  const pattern =
    parsed.kind === "ip" ? parsed.host : parsed.subdomainsOnly ? `*.${parsed.host}` : parsed.host;
  return { ok: true, pattern };
}

function parseWebDomainPattern(raw: string): ParsedPattern | { error: string } {
  const input = raw.trim().toLowerCase();
  if (!input) return { error: "A domain pattern cannot be empty." };
  if (input.length > MAX_PATTERN_CHARS * 2) return { error: `"${raw}" is too long.` };
  if (/\s/u.test(input)) return { error: `"${raw}" contains whitespace.` };
  let rest = input.replace(/^[a-z][a-z0-9+.-]*:\/\//u, "");
  // User information, path, query and fragment are not part of a host.
  const at = rest.lastIndexOf("@", rest.search(/[/?#]/u) >= 0 ? rest.search(/[/?#]/u) : rest.length);
  if (at >= 0) rest = rest.slice(at + 1);
  rest = rest.replace(/[/?#].*$/u, "");
  let subdomainsOnly = false;
  if (rest.startsWith("*.")) {
    subdomainsOnly = true;
    rest = rest.slice(2);
  }
  if (rest.includes("*")) return { error: `"${raw}": "*" is only allowed as a leading "*.".` };
  // A bare IPv6 address (no brackets) is accepted as a pattern.
  if (!rest.startsWith("[") && (rest.match(/:/gu)?.length ?? 0) >= 2) rest = `[${rest}]`;
  let host: string | null;
  try {
    host = webPolicyHostOf(`http://${rest}/`);
  } catch {
    host = null;
  }
  if (!host) return { error: `"${raw}" is not a valid domain.` };
  if (host.length > MAX_PATTERN_CHARS) return { error: `"${raw}" is too long.` };
  if (isIpHost(host)) {
    if (subdomainsOnly) return { error: `"${raw}": an IP address has no subdomains.` };
    return { kind: "ip", host };
  }
  return { kind: "domain", host, subdomainsOnly };
}

function matches(pattern: ParsedPattern, host: string): boolean {
  if (pattern.kind === "ip") return host === pattern.host;
  if (isIpHost(host)) return false;
  if (host === pattern.host) return !pattern.subdomainsOnly;
  return host.endsWith(`.${pattern.host}`);
}

function findMatch(patterns: readonly string[], host: string): string | undefined {
  for (const raw of patterns) {
    const parsed = parseWebDomainPattern(raw);
    if (!("error" in parsed) && matches(parsed, host)) return raw;
  }
  return undefined;
}

/** Whether any list is configured (an invalid file counts: it refuses everything). */
export function isWebDomainPolicyActive(policy: WebDomainPolicy | undefined): boolean {
  if (!policy) return false;
  if (policy.invalid) return true;
  return policy.layers.some(
    (layer) => layer.exclusive === true || layer.allowedDomains.length > 0 || layer.blockedDomains.length > 0,
  );
}

export function invalidWebDomainPolicyMessage(invalid: { path: string; reason: string }): string {
  return `Web domain policy file ${invalid.path} is invalid: ${invalid.reason}. Fix or remove it.`;
}

/** The policy's decision for one http(s) URL (specs/web-domain-policy.md, "Decision"). */
export function evaluateWebDomainPolicy(policy: WebDomainPolicy | undefined, url: string | URL): WebDomainPolicyDecision {
  if (!policy) return { allowed: true };
  const host = webPolicyHostOf(url);
  if (policy.invalid) {
    return { allowed: false, host: host ?? String(url), message: invalidWebDomainPolicyMessage(policy.invalid) };
  }
  if (!isWebDomainPolicyActive(policy)) return { allowed: true };
  if (!host) return { allowed: true };

  for (const layer of policy.layers) {
    const blockedBy = findMatch(layer.blockedDomains, host);
    if (blockedBy !== undefined) {
      return {
        allowed: false,
        host,
        message: `Blocked by the ${layer.scope} web domain policy: ${host} matches "${blockedBy}".`,
      };
    }
  }
  for (const layer of policy.layers) {
    if (!layer.exclusive) continue;
    if (findMatch(layer.allowedDomains, host) === undefined) {
      return {
        allowed: false,
        host,
        message: `Blocked by the restricted profile: ${host} has no web exception. Review it in Settings → Privacy & data → Restricted profile.`,
      };
    }
    if (urlCarriesCredential(url)) {
      return {
        allowed: false,
        host,
        message: "Blocked by the restricted profile: the address carries something that looks like a credential, and the profile never sends credentials in an address.",
      };
    }
  }
  for (const layer of policy.layers) {
    if (layer.exclusive || layer.allowedDomains.length === 0) continue;
    if (findMatch(layer.allowedDomains, host) === undefined) {
      return {
        allowed: false,
        host,
        message: `Not allowed by the ${layer.scope} web domain policy: ${host} is not in allowedDomains.`,
      };
    }
  }
  if (isIpHost(host)) {
    // IP literals pass only when an allow list names the address (checked above for each scope).
    const named = policy.layers.some((layer) => findMatch(layer.allowedDomains, host) !== undefined);
    if (!named) {
      return {
        allowed: false,
        host,
        message: `Not allowed by the web domain policy: ${host} is an IP address; add it to allowedDomains to reach it.`,
      };
    }
  }
  return { allowed: true };
}

/**
 * Validates the text of one policy file. Unknown keys, a wrong version, a non-list or an invalid
 * pattern are errors; patterns are returned normalized and deduplicated.
 */
export function parseWebDomainPolicyText(text: string): { ok: true; lists: WebDomainPolicyLists } | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not valid JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "the file must hold a JSON object" };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "version" && key !== "allowedDomains" && key !== "blockedDomains" && key !== "fetchOnlySeenUrls") {
      return { ok: false, error: `unknown key "${key}"` };
    }
  }
  if (record.version !== undefined && record.version !== WEB_DOMAIN_POLICY_VERSION) {
    return { ok: false, error: `unsupported version ${JSON.stringify(record.version)}` };
  }
  const allowed = normalizeList(record.allowedDomains, "allowedDomains");
  if (!allowed.ok) return allowed;
  const blocked = normalizeList(record.blockedDomains, "blockedDomains");
  if (!blocked.ok) return blocked;
  if (record.fetchOnlySeenUrls !== undefined && typeof record.fetchOnlySeenUrls !== "boolean") {
    return { ok: false, error: "fetchOnlySeenUrls must be true or false" };
  }
  return {
    ok: true,
    lists: {
      allowedDomains: allowed.list,
      blockedDomains: blocked.list,
      ...(typeof record.fetchOnlySeenUrls === "boolean" ? { fetchOnlySeenUrls: record.fetchOnlySeenUrls } : {}),
    },
  };
}

function normalizeList(value: unknown, key: string): { ok: true; list: string[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, list: [] };
  if (!Array.isArray(value)) return { ok: false, error: `${key} must be a list of domain patterns` };
  if (value.length > WEB_DOMAIN_POLICY_MAX_PATTERNS) {
    return { ok: false, error: `${key} has more than ${WEB_DOMAIN_POLICY_MAX_PATTERNS} patterns` };
  }
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return { ok: false, error: `${key} must contain only strings` };
    const normalized = normalizeWebDomainPattern(item);
    if (!normalized.ok) return { ok: false, error: `${key}: ${normalized.error}` };
    if (!list.includes(normalized.pattern)) list.push(normalized.pattern);
  }
  return { ok: true, list };
}

export function serializeWebDomainPolicy(lists: WebDomainPolicyLists): string {
  return `${JSON.stringify(
    {
      version: WEB_DOMAIN_POLICY_VERSION,
      allowedDomains: lists.allowedDomains,
      blockedDomains: lists.blockedDomains,
      ...(lists.fetchOnlySeenUrls === undefined ? {} : { fetchOnlySeenUrls: lists.fetchOnlySeenUrls }),
    },
    null,
    2,
  )}\n`;
}

/**
 * Whether WebFetch may open only addresses already seen in the task. On when the global or the
 * project file says `true`; otherwise on for an unattended run (no one can answer an approval)
 * unless the global file says `false`. A project file cannot turn it off: it only narrows.
 */
export function resolveFetchOnlySeenUrls(policy: WebDomainPolicy | undefined, input: { unattended: boolean }): boolean {
  const layers = policy?.layers ?? [];
  if (layers.some((layer) => layer.fetchOnlySeenUrls === true)) return true;
  if (!input.unattended) return false;
  return !layers.some((layer) => layer.scope === "global" && layer.fetchOnlySeenUrls === false);
}

/** Items whose URL the policy allows, and how many were removed. */
export function filterByWebDomainPolicy<T extends { url: string }>(
  policy: WebDomainPolicy | undefined,
  items: readonly T[],
): { kept: T[]; removed: number } {
  if (!isWebDomainPolicyActive(policy)) return { kept: [...items], removed: 0 };
  const kept = items.filter((item) => evaluateWebDomainPolicy(policy, item.url).allowed);
  return { kept, removed: items.length - kept.length };
}

/**
 * Domain lists to pass to a search provider as request parameters when the model gave none: the
 * union of block lists, and the allow list of a single scope (an intersection of two scopes cannot be
 * expressed as one list, so then none is sent). The local filter stays the authority.
 */
export function webDomainPolicyRequestHints(policy: WebDomainPolicy | undefined): {
  allowedDomains?: string[];
  blockedDomains?: string[];
} {
  if (!policy || policy.invalid) return {};
  // A "*." block pattern is not sent: the provider would read it as the whole domain.
  const blocked = [...new Set(policy.layers.flatMap((layer) => layer.blockedDomains))].filter(
    (pattern) => !isIpHost(pattern) && !pattern.startsWith("*."),
  );
  const allowLayers = policy.layers.filter((layer) => layer.allowedDomains.length > 0);
  const allowed =
    allowLayers.length === 1
      ? allowLayers[0]!.allowedDomains.filter((pattern) => !isIpHost(pattern)).map((pattern) => pattern.replace(/^\*\./u, ""))
      : undefined;
  return {
    ...(allowed && allowed.length > 0 ? { allowedDomains: allowed } : {}),
    ...(blocked.length > 0 && !allowed ? { blockedDomains: blocked } : {}),
  };
}
