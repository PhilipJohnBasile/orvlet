/**
 * Provider rate limits (specs/rate-limits-and-reset.md): the rate-limit headers a provider reported
 * on its last response, parsed into windows with provider-reported reset or effective-window data.
 * Nothing is estimated or counted locally.
 *
 * Pure: no file system, process or network access.
 */
import { z } from "zod";
import { parseDraftRateLimitHeaders } from "./provider-rate-limit-structured-fields.js";

export const PROVIDER_RATE_LIMITS_METHOD = "session/providerRateLimits";
export const PROVIDER_RATE_LIMIT_MAX_WINDOWS = 16;
const MAX_RAW_RESET_CHARS = 64;

export const providerRateLimitWindowSchema = z.object({
  name: z.string().min(1).max(64),
  limit: z.number().nonnegative().optional(),
  remaining: z.number().nonnegative().optional(),
  /** Absolute reset time (ISO), computed from the response time. */
  resetAt: z.string().optional(),
  /**
   * Remaining share of a window, 0..1, when a source reports a fraction instead of a limit and
   * remaining pair (for example a CLIProxyAPI hub quota bucket). It is never estimated.
   */
  remainingFraction: z.number().min(0).max(1).optional(),
  /** Quota unit explicitly reported with an IETF RateLimit-Policy. */
  unit: z.string().min(1).max(64).optional(),
  /** Policy window length in seconds; it is not a reset countdown. */
  policyWindowSeconds: z.number().int().nonnegative().optional(),
  /** RateLimit's effective-window parameter; it is not a reset timestamp. */
  effectiveWindowSeconds: z.number().int().nonnegative().optional(),
  /** The reset value as the provider sent it. */
  reset: z.string().max(MAX_RAW_RESET_CHARS).optional(),
});
export type ProviderRateLimitWindow = z.infer<typeof providerRateLimitWindowSchema>;

export const providerRateLimitSnapshotSchema = z.object({
  providerId: z.string().min(1),
  /** The opaque saved-credential reference the request was bound to (an account), never a key. */
  credentialRef: z.string().max(200).optional(),
  observedAt: z.string(),
  httpStatus: z.number().int(),
  windows: z.array(providerRateLimitWindowSchema).max(PROVIDER_RATE_LIMIT_MAX_WINDOWS),
  retryAfterAt: z.string().optional(),
});
export type ProviderRateLimitSnapshot = z.infer<typeof providerRateLimitSnapshotSchema>;

export const providerRateLimitsParamsSchema = z.strictObject({
  sessionId: z.string().min(1),
});
export type ProviderRateLimitsParams = z.infer<typeof providerRateLimitsParamsSchema>;

export const providerRateLimitsResultSchema = z.object({
  sessionId: z.string(),
  providers: z.array(providerRateLimitSnapshotSchema),
});
export type ProviderRateLimitsResult = z.infer<typeof providerRateLimitsResultSchema>;

type HeaderSource =
  | Headers
  | Record<string, string | undefined>
  | ReadonlyArray<readonly [string, string]>;

type ResetStyle = "duration" | "date" | "generic";

interface WindowDraft {
  limit?: number;
  remaining?: number;
  reset?: string;
  style: ResetStyle;
}

const OPENAI_STYLE = /^x-ratelimit-(limit|remaining|reset)-([a-z0-9][a-z0-9-]{0,47})$/u;
const ANTHROPIC_STYLE = /^anthropic-ratelimit-([a-z0-9][a-z0-9-]{0,47}?)-(limit|remaining|reset)$/u;
const GENERIC_STYLE = /^(?:x-)?ratelimit-(limit|remaining|reset)$/u;
const DURATION =
  /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/u;
const PLAIN_NUMBER = /^\d+(?:\.\d+)?$/u;

function toEntries(headers: HeaderSource): Array<[string, string]> {
  if (Array.isArray(headers)) {
    return (headers as ReadonlyArray<readonly [string, string]>).map(([name, value]) => [
      String(name),
      String(value),
    ]);
  }
  // Duck-typed: a provider transport may hand back another realm's Headers (the undici package's
  // class is not the global one), which `instanceof Headers` would miss.
  const candidate = headers as Headers;
  if (typeof candidate.forEach === "function") {
    const entries: Array<[string, string]> = [];
    candidate.forEach((value: string, name: string) => entries.push([name, value]));
    return entries;
  }
  return Object.entries(headers as Record<string, string | undefined>).flatMap(([name, value]) =>
    value === undefined ? [] : [[name, String(value)] as [string, string]],
  );
}

function parseCount(raw: string): number | undefined {
  const text = raw.trim();
  if (!PLAIN_NUMBER.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** `1s`, `6m0s`, `20ms`, `1h2m3.5s` in milliseconds; undefined when it is not such a duration. */
export function parseRateLimitDurationMs(raw: string): number | undefined {
  const text = raw.trim();
  if (!text || PLAIN_NUMBER.test(text)) return undefined;
  const match = DURATION.exec(text);
  if (!match || match.slice(1).every((part) => part === undefined)) return undefined;
  const [, hours, minutes, seconds, millis] = match;
  const total =
    Number(hours ?? 0) * 3_600_000 +
    Number(minutes ?? 0) * 60_000 +
    Number(seconds ?? 0) * 1_000 +
    Number(millis ?? 0);
  return Number.isFinite(total) ? total : undefined;
}

function parseDateMs(text: string): number | undefined {
  const value = Date.parse(text);
  return Number.isFinite(value) ? value : undefined;
}

/** The absolute reset time in milliseconds, or undefined when the value cannot be read. */
export function parseRateLimitResetMs(
  raw: string,
  style: ResetStyle,
  nowMs: number,
): number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const duration = parseRateLimitDurationMs(text);
  if (duration !== undefined) return nowMs + duration;
  if (PLAIN_NUMBER.test(text)) {
    const value = Number(text);
    if (style === "duration") return nowMs + value * 1_000;
    if (style === "date") return value * 1_000;
    if (value > 1e12) return value;
    if (value > 1e9) return value * 1_000;
    return nowMs + value * 1_000;
  }
  return parseDateMs(text);
}

/** `retry-after-ms` or `retry-after` (seconds or HTTP date) as an absolute time. */
export function parseRetryAfterAtMs(
  entries: ReadonlyMap<string, string>,
  nowMs: number,
): number | undefined {
  const ms = entries.get("retry-after-ms");
  if (ms !== undefined) {
    const value = parseCount(ms);
    if (value !== undefined) return nowMs + value;
  }
  const after = entries.get("retry-after");
  if (after === undefined) return undefined;
  const seconds = parseCount(after);
  if (seconds !== undefined) return nowMs + seconds * 1_000;
  return parseDateMs(after.trim());
}

/**
 * The rate-limit windows and retry time a response reported, or null when it carried no window and
 * no retry time on a 429.
 */
export function parseProviderRateLimitHeaders(input: {
  providerId: string;
  credentialRef?: string;
  headers: HeaderSource;
  httpStatus: number;
  nowMs: number;
}): ProviderRateLimitSnapshot | null {
  const byName = new Map<string, string>();
  const structuredRateLimitHeaders = new Map<string, string[]>();
  for (const [name, value] of toEntries(input.headers)) {
    const normalizedName = name.toLowerCase();
    if (normalizedName === "ratelimit" || normalizedName === "ratelimit-policy") {
      const values = structuredRateLimitHeaders.get(normalizedName) ?? [];
      values.push(value);
      structuredRateLimitHeaders.set(normalizedName, values);
    } else {
      byName.set(normalizedName, value);
    }
  }
  const windows = new Map<string, WindowDraft>();
  const draft = (name: string, style: ResetStyle): WindowDraft | undefined => {
    const current = windows.get(name);
    if (current) return current;
    if (windows.size >= PROVIDER_RATE_LIMIT_MAX_WINDOWS) return undefined;
    const created: WindowDraft = { style };
    windows.set(name, created);
    return created;
  };
  const apply = (name: string, field: string, value: string, style: ResetStyle) => {
    const target = draft(name, style);
    if (!target) return;
    if (field === "limit") {
      const count = parseCount(value);
      if (count !== undefined) target.limit = count;
    } else if (field === "remaining") {
      const count = parseCount(value);
      if (count !== undefined) target.remaining = count;
    } else if (field === "reset") {
      target.reset = value.trim().slice(0, MAX_RAW_RESET_CHARS);
    }
  };
  for (const [name, value] of [...byName.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const openai = OPENAI_STYLE.exec(name);
    if (openai) {
      apply(openai[2]!, openai[1]!, value, "duration");
      continue;
    }
    const anthropic = ANTHROPIC_STYLE.exec(name);
    if (anthropic) {
      apply(anthropic[1]!, anthropic[2]!, value, "date");
      continue;
    }
    const generic = GENERIC_STYLE.exec(name);
    if (generic) apply("general", generic[1]!, value, "generic");
  }
  const parsedWindows: ProviderRateLimitWindow[] = [];
  for (const [name, window] of windows) {
    const resetMs = window.reset
      ? parseRateLimitResetMs(window.reset, window.style, input.nowMs)
      : undefined;
    if (window.limit === undefined && window.remaining === undefined && window.reset === undefined)
      continue;
    parsedWindows.push({
      name,
      ...(window.limit === undefined ? {} : { limit: window.limit }),
      ...(window.remaining === undefined ? {} : { remaining: window.remaining }),
      ...(resetMs === undefined ? {} : { resetAt: new Date(resetMs).toISOString() }),
      ...(window.reset === undefined ? {} : { reset: window.reset }),
    });
  }
  const draftWindows = parseDraftRateLimitHeaders({
    ...(structuredRateLimitHeaders.has("ratelimit")
      ? { rateLimit: structuredRateLimitHeaders.get("ratelimit")!.join(",") }
      : {}),
    ...(structuredRateLimitHeaders.has("ratelimit-policy")
      ? { rateLimitPolicy: structuredRateLimitHeaders.get("ratelimit-policy")!.join(",") }
      : {}),
    maxWindows: PROVIDER_RATE_LIMIT_MAX_WINDOWS,
  });
  parsedWindows.push(
    ...draftWindows.slice(0, PROVIDER_RATE_LIMIT_MAX_WINDOWS - parsedWindows.length),
  );
  const retryAfterMs = parseRetryAfterAtMs(byName, input.nowMs);
  const retryAfter = retryAfterMs === undefined ? undefined : new Date(retryAfterMs).toISOString();
  if (parsedWindows.length === 0 && !(input.httpStatus === 429 && retryAfter)) return null;
  return {
    providerId: input.providerId,
    ...(input.credentialRef ? { credentialRef: input.credentialRef } : {}),
    observedAt: new Date(input.nowMs).toISOString(),
    httpStatus: input.httpStatus,
    windows: parsedWindows,
    ...(retryAfter ? { retryAfterAt: retryAfter } : {}),
  };
}

const WINDOW_LABELS: Record<string, string> = {
  requests: "Requests",
  tokens: "Tokens",
  "input-tokens": "Input tokens",
  "output-tokens": "Output tokens",
  general: "Rate limit",
};

export function describeRateLimitWindow(name: string): string {
  const known = WINDOW_LABELS[name];
  if (known) return known;
  const spaced = name.replace(/-/gu, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** A short "12 s", "6 min", "2 h 5 min" from milliseconds. */
export function formatRateLimitDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

const count = (value: number) => value.toLocaleString("en-US");

export interface RateLimitFormatOptions {
  nowMs: number;
  /** How to name the record's account; the default names the credential by its last characters. */
  describeCredential?: (credentialRef: string) => string | undefined;
  /** Local time of an ISO string; defaults to the runtime's locale time. */
  formatTime?: (iso: string) => string;
}

function defaultTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** The first line names the provider; the following lines describe each window and the retry time. */
export function formatProviderRateLimitLines(
  snapshot: ProviderRateLimitSnapshot,
  options: RateLimitFormatOptions,
): string[] {
  const time = options.formatTime ?? defaultTime;
  const describe = options.describeCredential ?? ((ref: string) => `credential …${ref.slice(-8)}`);
  const account = snapshot.credentialRef ? describe(snapshot.credentialRef) : undefined;
  const lines = [
    `${snapshot.providerId}${account ? ` · ${account}` : ""} · reported ${time(snapshot.observedAt)} · HTTP ${snapshot.httpStatus}`,
  ];
  for (const window of snapshot.windows) {
    const parts: string[] = [];
    if (window.remainingFraction !== undefined) {
      parts.push(`${Math.round(window.remainingFraction * 100)}% left`);
    } else if (window.remaining !== undefined && window.limit !== undefined) {
      parts.push(`${count(window.remaining)} of ${count(window.limit)} left`);
    } else if (window.remaining !== undefined) {
      parts.push(`${count(window.remaining)} left`);
    } else if (window.limit !== undefined) {
      parts.push(`limit ${count(window.limit)}`);
    }
    if (window.effectiveWindowSeconds !== undefined) {
      parts.push(
        "effective window " + formatRateLimitDuration(window.effectiveWindowSeconds * 1_000),
      );
    }
    if (window.policyWindowSeconds !== undefined) {
      parts.push("policy window " + formatRateLimitDuration(window.policyWindowSeconds * 1_000));
    }
    if (window.resetAt) {
      const resetMs = Date.parse(window.resetAt);
      parts.push(
        resetMs > options.nowMs
          ? `resets ${time(window.resetAt)} (in ${formatRateLimitDuration(resetMs - options.nowMs)})`
          : `reset at ${time(window.resetAt)} (passed; the next response shows current values)`,
      );
    } else if (window.reset !== undefined) {
      parts.push(`resets "${window.reset}"`);
    }
    const label =
      describeRateLimitWindow(window.name) + (window.unit ? " (" + window.unit + ")" : "");
    lines.push(label + ": " + parts.join(" · "));
  }
  if (snapshot.retryAfterAt) {
    const retryMs = Date.parse(snapshot.retryAfterAt);
    lines.push(
      retryMs > options.nowMs
        ? `Retry after ${time(snapshot.retryAfterAt)} (in ${formatRateLimitDuration(retryMs - options.nowMs)})`
        : `Retry after ${time(snapshot.retryAfterAt)} (passed)`,
    );
  }
  return lines;
}
