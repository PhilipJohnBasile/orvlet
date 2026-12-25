/**
 * Current HTTPAPI RateLimit Internet-Draft structured-field parser.
 *
 * Pure and bounded. The public snapshot schema remains owned by provider-rate-limits.ts.
 */
import type { ProviderRateLimitWindow } from "./provider-rate-limits.js";

type StructuredFieldValue =
  | { kind: "string" | "display-string" | "token" | "bytes"; value: string }
  | { kind: "integer" | "decimal" | "date"; value: number }
  | { kind: "boolean"; value: boolean };

interface StructuredFieldItem {
  value: StructuredFieldValue;
  params: ReadonlyMap<string, StructuredFieldValue>;
}

const MAX_STRUCTURED_RATE_LIMIT_HEADER_CHARS = 4_096;
const STRUCTURED_FIELD_INTEGER = /^-?\d{1,15}$/u;
const STRUCTURED_FIELD_DECIMAL = /^-?\d{1,12}\.\d{1,3}$/u;
const STRUCTURED_FIELD_TOKEN = /^[A-Za-z*][A-Za-z0-9!#$%&'*+\-.^_\x60|~:/]*$/u;
const STRUCTURED_FIELD_KEY = /^[a-z*][a-z0-9_.*-]*$/u;
const STRUCTURED_FIELD_BASE64 = /^:([A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?:$/u;

/**
 * Parses the HTTPAPI draft's List-of-Items profile. The input and retained item count are bounded;
 * malformed structured fields are ignored as a whole instead of partially inventing a window.
 */
function parseStructuredFieldList(raw: string, maxItems: number): StructuredFieldItem[] | null {
  if (!raw || raw.length > MAX_STRUCTURED_RATE_LIMIT_HEADER_CHARS) return null;
  let index = 0;
  const items: StructuredFieldItem[] = [];

  const skipSpaces = () => {
    while (raw[index] === " ") index += 1;
  };

  const parseString = (): string | null => {
    if (raw[index] !== '"') return null;
    index += 1;
    let value = "";
    while (index < raw.length) {
      const character = raw[index]!;
      index += 1;
      if (character === '"') return value;
      if (character === "\\") {
        const escaped = raw[index];
        if (escaped !== '"' && escaped !== "\\") return null;
        value += escaped;
        index += 1;
        continue;
      }
      const code = character.charCodeAt(0);
      if (code < 0x20 || code > 0x7e) return null;
      value += character;
    }
    return null;
  };

  const parseBareValue = (): StructuredFieldValue | null => {
    if (raw[index] === '"') {
      const value = parseString();
      return value === null ? null : { kind: "string", value };
    }
    if (raw[index] === "%" && raw[index + 1] === '"') {
      index += 2;
      let encoded = "";
      while (index < raw.length) {
        const character = raw[index]!;
        if (character === '"') {
          index += 1;
          try {
            return { kind: "display-string", value: decodeURIComponent(encoded) };
          } catch {
            return null;
          }
        }
        if (character === "%") {
          if (!/^[0-9A-Fa-f]{2}$/u.test(raw.slice(index + 1, index + 3))) return null;
          encoded += raw.slice(index, index + 3);
          index += 3;
          continue;
        }
        const code = character.charCodeAt(0);
        if (code < 0x20 || code > 0x7e) return null;
        encoded += character;
        index += 1;
      }
      return null;
    }
    if (raw[index] === ":") {
      const end = raw.indexOf(":", index + 1);
      if (end < 0) return null;
      const value = raw.slice(index, end + 1);
      if (!STRUCTURED_FIELD_BASE64.test(value)) return null;
      index = end + 1;
      return { kind: "bytes", value };
    }
    if (raw[index] === "?") {
      const value = raw.slice(index, index + 2);
      if (value !== "?0" && value !== "?1") return null;
      index += 2;
      return { kind: "boolean", value: value === "?1" };
    }

    const start = index;
    while (index < raw.length && !/[ ,;\t]/u.test(raw[index]!)) index += 1;
    if (start === index) return null;
    const text = raw.slice(start, index);
    if (text.startsWith("@") && STRUCTURED_FIELD_INTEGER.test(text.slice(1))) {
      const value = Number(text.slice(1));
      return Number.isFinite(value) ? { kind: "date", value } : null;
    }
    if (STRUCTURED_FIELD_INTEGER.test(text)) {
      const value = Number(text);
      return Number.isSafeInteger(value) ? { kind: "integer", value } : null;
    }
    if (STRUCTURED_FIELD_DECIMAL.test(text)) {
      const value = Number(text);
      return Number.isFinite(value) ? { kind: "decimal", value } : null;
    }
    return STRUCTURED_FIELD_TOKEN.test(text) ? { kind: "token", value: text } : null;
  };

  skipSpaces();
  if (index >= raw.length) return null;
  while (index < raw.length) {
    const value = parseBareValue();
    if (!value) return null;
    const params = new Map<string, StructuredFieldValue>();
    while (raw[index] === ";") {
      index += 1;
      skipSpaces();
      const keyStart = index;
      while (index < raw.length && /[a-z0-9_.*-]/u.test(raw[index]!)) index += 1;
      const key = raw.slice(keyStart, index);
      if (!STRUCTURED_FIELD_KEY.test(key) || params.has(key)) return null;
      const paramValue =
        raw[index] === "="
          ? (() => {
              index += 1;
              return parseBareValue();
            })()
          : { kind: "boolean" as const, value: true };
      if (!paramValue) return null;
      params.set(key, paramValue);
    }
    if (items.length < maxItems) items.push({ value, params });
    skipSpaces();
    if (index >= raw.length) break;
    if (raw[index] !== ",") return null;
    index += 1;
    skipSpaces();
    if (index >= raw.length) return null;
  }
  return items.length ? items : null;
}

interface DraftRateLimitPolicy {
  limit: number;
  unit: string;
  partitionKey?: string;
  policyWindowSeconds?: number;
}

interface DraftRateLimitUsage {
  remaining: number;
  partitionKey?: string;
  effectiveWindowSeconds?: number;
}

function structuredFieldInteger(
  params: ReadonlyMap<string, StructuredFieldValue>,
  name: string,
): number | undefined {
  const value = params.get(name);
  return value?.kind === "integer" && value.value >= 0 ? value.value : undefined;
}

function parseDraftRateLimitPolicies(
  raw: string,
  maxItems: number,
): Map<string, DraftRateLimitPolicy> | null {
  const items = parseStructuredFieldList(raw, maxItems);
  if (!items) return null;
  const policies = new Map<string, DraftRateLimitPolicy>();
  for (const item of items) {
    if (item.value.kind !== "string" || !item.value.value || item.value.value.length > 64)
      return null;
    const name = item.value.value;
    const limit = structuredFieldInteger(item.params, "q");
    const unitValue = item.params.get("qu");
    const windowSeconds = structuredFieldInteger(item.params, "w");
    const partitionKey = item.params.get("pk");
    if (
      limit === undefined ||
      (unitValue !== undefined && unitValue.kind !== "string") ||
      (item.params.has("w") && (windowSeconds === undefined || windowSeconds === 0)) ||
      (partitionKey !== undefined && partitionKey.kind !== "bytes") ||
      policies.has(name)
    ) {
      return null;
    }
    const unit = unitValue?.kind === "string" ? unitValue.value : "requests";
    if (!unit || unit.length > 64) return null;
    policies.set(name, {
      limit,
      unit,
      ...(partitionKey?.kind === "bytes" ? { partitionKey: partitionKey.value } : {}),
      ...(windowSeconds === undefined ? {} : { policyWindowSeconds: windowSeconds }),
    });
  }
  return policies;
}

function parseDraftRateLimitUsage(
  raw: string,
  maxItems: number,
): Map<string, DraftRateLimitUsage> | null {
  const items = parseStructuredFieldList(raw, maxItems);
  if (!items) return null;
  const usage = new Map<string, DraftRateLimitUsage>();
  for (const item of items) {
    if (item.value.kind !== "string" || !item.value.value || item.value.value.length > 64)
      return null;
    const name = item.value.value;
    const remaining = structuredFieldInteger(item.params, "r");
    const effectiveWindowSeconds = structuredFieldInteger(item.params, "t");
    const partitionKey = item.params.get("pk");
    if (
      remaining === undefined ||
      (item.params.has("t") && effectiveWindowSeconds === undefined) ||
      (partitionKey !== undefined && partitionKey.kind !== "bytes") ||
      usage.has(name)
    ) {
      return null;
    }
    usage.set(name, {
      remaining,
      ...(partitionKey?.kind === "bytes" ? { partitionKey: partitionKey.value } : {}),
      ...(effectiveWindowSeconds === undefined ? {} : { effectiveWindowSeconds }),
    });
  }
  return usage;
}

/**
 * Converts the current HTTPAPI draft's RateLimit and RateLimit-Policy lists into provider-reported
 * windows. The t parameter is an effective window, not an asserted reset time; w is the policy size.
 */
export function parseDraftRateLimitHeaders(input: {
  rateLimit?: string;
  rateLimitPolicy?: string;
  maxWindows: number;
}): ProviderRateLimitWindow[] {
  const policies = input.rateLimitPolicy
    ? parseDraftRateLimitPolicies(input.rateLimitPolicy, input.maxWindows)
    : null;
  const usage = input.rateLimit
    ? parseDraftRateLimitUsage(input.rateLimit, input.maxWindows)
    : null;
  const windows: ProviderRateLimitWindow[] = [];
  const representedPolicies = new Set<string>();
  for (const [name, current] of usage ?? []) {
    const policy = policies?.get(name);
    const matchingPolicy =
      policy &&
      (!policy.partitionKey ||
        !current.partitionKey ||
        policy.partitionKey === current.partitionKey)
        ? policy
        : undefined;
    if (matchingPolicy) representedPolicies.add(name);
    windows.push({
      name,
      remaining: current.remaining,
      ...(matchingPolicy ? { limit: matchingPolicy.limit, unit: matchingPolicy.unit } : {}),
      ...(matchingPolicy?.policyWindowSeconds === undefined
        ? {}
        : { policyWindowSeconds: matchingPolicy.policyWindowSeconds }),
      ...(current.effectiveWindowSeconds === undefined
        ? {}
        : { effectiveWindowSeconds: current.effectiveWindowSeconds }),
    });
  }
  for (const [name, policy] of policies ?? []) {
    if (representedPolicies.has(name)) continue;
    windows.push({
      name,
      limit: policy.limit,
      unit: policy.unit,
      ...(policy.policyWindowSeconds === undefined
        ? {}
        : { policyWindowSeconds: policy.policyWindowSeconds }),
    });
  }
  return windows;
}
