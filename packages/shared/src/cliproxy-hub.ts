/**
 * CLIProxyAPI hub as a read-only usage-limits source (row 3120;
 * specs/cliproxy-hub-row3120.md). Pure: validates shapes and normalizes reported windows into the
 * shared provider-rate-limit contract. It never contacts a hub or resets/redeems anything.
 */
import { z } from "zod";
import type { ProviderRateLimitWindow } from "./provider-rate-limits.js";

import {
  CLIPROXY_HUB_SETTINGS_VERSION, CLIPROXY_HUB_CREDENTIAL_PREFIX, CLIPROXY_HUB_REPORTED_SOURCE, CLIPROXY_HUB_MANAGEMENT_PATH,
} from "./cliproxy-hub-constants.js";
export * from "./cliproxy-hub-constants.js";

export interface CliProxyHubSettings {
  version: typeof CLIPROXY_HUB_SETTINGS_VERSION;
  enabled: boolean;
  url: string;
}

export const DEFAULT_CLIPROXY_HUB_SETTINGS: CliProxyHubSettings = Object.freeze({
  version: CLIPROXY_HUB_SETTINGS_VERSION,
  enabled: false,
  url: "",
}) as CliProxyHubSettings;

export const cliproxyHubSettingsFileSchema = z
  .object({
    version: z.literal(CLIPROXY_HUB_SETTINGS_VERSION),
    enabled: z.boolean(),
    url: z.string().max(2_048),
  })
  .strict();

/** One manual save. `undefined` keeps a saved management key; `null` or "" removes it. */
export const cliproxyHubSettingsUpdateSchema = z
  .object({
    enabled: z.boolean(),
    url: z.string().max(2_048),
    managementKey: z.string().max(16_384).nullable().optional(),
  })
  .strict();
export type CliProxyHubSettingsUpdate = z.infer<typeof cliproxyHubSettingsUpdateSchema>;

export interface CliProxyHubSettingsView {
  enabled: boolean;
  url: string;
  /** Whether a management key is saved; the key itself is never returned. */
  hasManagementKey: boolean;
  /** The local settings file, shown for diagnostics only. */
  settingsPath: string;
}

export interface CliProxyHubAccount {
  authIndex: string;
  name: string;
  provider: string;
  label?: string;
  email?: string;
  status?: string;
  disabled: boolean;
  unavailable: boolean;
  quotaPluginId?: string;
  /** A plugin read failed; prior windows may be displayed as stale. */
  quotaReadFailed?: boolean;
  stale?: boolean;
  /** Windows the hub or its provider reported; never estimated locally. */
  windows: ProviderRateLimitWindow[];
  /** When the hub observed these windows, when it said so. */
  observedAt?: string;
  /** Why this account has no windows or a partial read. */
  note?: string;
}

export interface CliProxyHubSnapshot {
  source: typeof CLIPROXY_HUB_REPORTED_SOURCE;
  /** The normalized hub base URL; no key, credentials, query or fragment. */
  hubUrl: string;
  /** When this read finished. */
  readAt: string;
  accounts: CliProxyHubAccount[];
  incomplete?: { reason: "deadline" | "account-limit"; omittedAccounts: number };
}

export type CliProxyHubReadResult =
  | { status: "disabled"; configurationUrl: string | null }
  | { status: "not-configured"; problem: string; configurationUrl: string | null }
  | { status: "ok"; snapshot: CliProxyHubSnapshot }
  | { status: "failed"; problem: string; configurationUrl: string | null };

export type CliProxyHubUrlResult = { ok: true; url: string } | { ok: false; problem: string };

/** Validates a hub base URL: http(s), no credentials/query/fragment; drops a management suffix. */
export function normalizeCliProxyHubUrl(raw: string): CliProxyHubUrlResult {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_048)
    return {
      ok: false,
      problem: "Enter the hub's http:// or https:// URL (at most 2048 characters).",
    };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, problem: "Enter a full http:// or https:// URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, problem: "The hub URL must use http:// or https://." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, problem: "Put the management key in the key field, not in the URL." };
  }
  if (parsed.search || parsed.hash)
    return { ok: false, problem: "The hub URL cannot have a query string or fragment." };
  let pathname = parsed.pathname.replace(/\/+$/u, "");
  for (const suffix of ["/v8/management", "/v0/management"]) {
    if (pathname.endsWith(suffix)) {
      pathname = pathname.slice(0, -suffix.length).replace(/\/+$/u, "");
      break;
    }
  }
  return { ok: true, url: `${parsed.origin}${pathname === "/" ? "" : pathname}` };
}

/** The credential-store key for one hub origin, scoped so another URL cannot reuse the secret. */
export function cliproxyHubCredentialKey(url: string): string {
  const normalized = normalizeCliProxyHubUrl(url);
  if (!normalized.ok) throw new Error(normalized.problem);
  const origin = new URL(normalized.url).origin;
  return `${CLIPROXY_HUB_CREDENTIAL_PREFIX}${encodeURIComponent(origin)}:management-key`;
}

export function cliproxyHubManagementBase(url: string): string {
  const normalized = normalizeCliProxyHubUrl(url);
  if (!normalized.ok) throw new Error(normalized.problem);
  return `${normalized.url}${CLIPROXY_HUB_MANAGEMENT_PATH}`;
}

export function serializeCliProxyHubSettings(settings: CliProxyHubSettings): string {
  const parsed = cliproxyHubSettingsFileSchema.parse(settings);
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

export function parseCliProxyHubSettingsText(
  text: string,
): { ok: true; settings: CliProxyHubSettings } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The CLIProxyAPI hub settings file is not valid JSON." };
  }
  const parsed = cliproxyHubSettingsFileSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: "The CLIProxyAPI hub settings file has an invalid shape." };
  }
  if (parsed.data.url) {
    const normalized = normalizeCliProxyHubUrl(parsed.data.url);
    if (!normalized.ok || normalized.url !== parsed.data.url) {
      return { ok: false, error: "The CLIProxyAPI hub settings file has an invalid URL." };
    }
  }
  return { ok: true, settings: parsed.data };
}

function lowerCaseSignals(signals: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [name, value] of Object.entries(signals)) map.set(name.toLowerCase(), value);
  return map;
}

function finiteNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || !raw.trim()) return undefined;
  const value = Number(raw.trim());
  return Number.isFinite(value) ? value : undefined;
}

/** Unix seconds (or milliseconds above 10^12) or an HTTP/RFC 3339 date. */
export function parseHubTimestamp(raw: string | undefined): Date | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(value)) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
    return new Date(numeric > 1_000_000_000_000 ? numeric : numeric * 1_000);
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed) : undefined;
}

function isoOrUndefined(date: Date | undefined): string | undefined {
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function codexWindowName(scope: string, windowMinutes?: number, limitName?: string): string {
  if (limitName) return limitName;
  if (windowMinutes !== undefined && windowMinutes > 0) {
    if (windowMinutes === 10_080) return "7d";
    if (windowMinutes % 1_440 === 0) return `${windowMinutes / 1_440}d`;
    if (windowMinutes % 60 === 0) return `${windowMinutes / 60}h`;
    return `${windowMinutes}m`;
  }
  return scope;
}

function codexWindow(
  signals: Map<string, string>,
  signalPrefix: string,
  observedAt: Date | undefined,
  limitName?: string,
): ProviderRateLimitWindow | null {
  const used = finiteNumber(signals.get(`${signalPrefix}-used-percent`));
  if (used === undefined || used < 0 || used > 100) return null;
  const windowMinutes = finiteNumber(signals.get(`${signalPrefix}-window-minutes`));
  const resetAtRaw = signals.get(`${signalPrefix}-reset-at`);
  const resetAfterSeconds = finiteNumber(signals.get(`${signalPrefix}-reset-after-seconds`));
  const resetAtFromAbsolute = parseHubTimestamp(resetAtRaw);
  const resetAtFromRelative =
    resetAtFromAbsolute === undefined &&
    resetAfterSeconds !== undefined &&
    resetAfterSeconds >= 0 &&
    observedAt
      ? new Date(observedAt.getTime() + resetAfterSeconds * 1_000)
      : undefined;
  const resetAt = isoOrUndefined(resetAtFromAbsolute ?? resetAtFromRelative);
  const name = codexWindowName(
    signalPrefix.split("-").at(-1) ?? signalPrefix,
    windowMinutes,
    limitName,
  );
  return {
    name,
    remainingFraction: Math.min(1, Math.max(0, (100 - used) / 100)),
    ...(resetAt ? { resetAt } : {}),
    ...(resetAtRaw ? { reset: resetAtRaw.slice(0, 64) } : {}),
  };
}

/**
 * Codex's own passive quota headers, as CLIProxyAPI exposes them in a credential's `quota.signals`
 * or `model_quotas`. Percent used is the provider's report; remaining is its complement.
 */
export function codexWindowsFromSignals(
  signals: Record<string, string>,
  observedAt?: Date,
): ProviderRateLimitWindow[] {
  const map = lowerCaseSignals(signals);
  const windows: ProviderRateLimitWindow[] = [];
  for (const scope of ["primary", "secondary"]) {
    const window = codexWindow(map, `x-codex-${scope}`, observedAt);
    if (window) windows.push(window);
  }
  const additionalPrefix = "x-codex-additional-";
  const additional = new Map<string, string>();
  for (const name of map.keys()) {
    if (name.startsWith(additionalPrefix)) {
      const rest = name.slice(additionalPrefix.length);
      const marker = rest.indexOf("-primary-");
      if (marker > 0) {
        const identifier = rest.slice(0, marker);
        const prefix = `${additionalPrefix}${identifier}-primary`;
        additional.set(
          prefix,
          map.get(`${additionalPrefix}${identifier}-limit-name`) ?? identifier,
        );
      }
      continue;
    }
    // The HTTP path names an additional limit by its short identifier without the additional- prefix.
    const httpAdditional =
      /^x-codex-(?!primary-|secondary-|additional-)([a-z0-9._-]+?)-primary-used-percent$/u.exec(
        name,
      );
    if (httpAdditional?.[1]) {
      const identifier = httpAdditional[1];
      additional.set(
        `x-codex-${identifier}-primary`,
        map.get(`x-codex-${identifier}-limit-name`) ?? identifier,
      );
    }
  }
  for (const [prefix, limitName] of additional) {
    const window = codexWindow(map, prefix, observedAt, limitName);
    if (window) windows.push(window);
  }
  return dedupeWindows(windows);
}

/** Claude's passive unified rate-limit headers (5-hour and 7-day windows). */
export function claudeWindowsFromSignals(
  signals: Record<string, string>,
): ProviderRateLimitWindow[] {
  const map = lowerCaseSignals(signals);
  const windows: ProviderRateLimitWindow[] = [];
  for (const window of [
    { key: "5h", name: "5h" },
    { key: "7d", name: "7d" },
    { key: "7d_oi", name: "7d_oi" },
  ]) {
    const used = finiteNumber(map.get(`anthropic-ratelimit-unified-${window.key}-utilization`));
    if (used === undefined || used < 0 || used > 1) continue;
    const resetRaw = map.get(`anthropic-ratelimit-unified-${window.key}-reset`);
    const resetAt = isoOrUndefined(parseHubTimestamp(resetRaw));
    windows.push({
      name: window.name,
      remainingFraction: Math.min(1, Math.max(0, 1 - used)),
      ...(resetAt ? { resetAt } : {}),
      ...(resetRaw ? { reset: resetRaw.slice(0, 64) } : {}),
    });
  }
  return dedupeWindows(windows);
}

export function windowsFromHubSignals(
  provider: string,
  signals: Record<string, string>,
  observedAt?: Date,
): ProviderRateLimitWindow[] {
  switch (provider.toLowerCase()) {
    case "codex":
      return codexWindowsFromSignals(signals, observedAt);
    case "claude":
      return claudeWindowsFromSignals(signals);
    default:
      return [];
  }
}

const quotaBucketSchema = z
  .object({
    window: z.string().max(120).optional(),
    remainingFraction: z.number().optional(),
    remaining_fraction: z.number().optional(),
    resetTime: z.string().max(200).optional(),
    reset_time: z.string().max(200).optional(),
    description: z.string().max(500).optional(),
  })
  .passthrough();

const quotaGroupSchema = z
  .object({
    displayName: z.string().max(120).optional(),
    display_name: z.string().max(120).optional(),
    buckets: z.array(quotaBucketSchema).max(64).optional(),
  })
  .passthrough();

// Only the windows matter here: subscription and summary are ignored (they are billing data).
export const cliproxyHubQuotaResponseSchema = z
  .object({
    groups: z.array(quotaGroupSchema).max(32).optional(),
    serverTimeOffsetMs: z.number().optional(),
    server_time_offset_ms: z.number().optional(),
  })
  .passthrough();
export type CliProxyHubQuotaResponse = z.infer<typeof cliproxyHubQuotaResponseSchema>;

/** Normalized hub quota buckets, read-only; a bucket without a valid fraction is omitted. */
export function windowsFromHubQuota(response: CliProxyHubQuotaResponse): ProviderRateLimitWindow[] {
  const windows: ProviderRateLimitWindow[] = [];
  for (const group of response.groups ?? []) {
    const groupName = (group.displayName ?? group.display_name ?? "").trim();
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remainingFraction ?? bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction) || fraction < 0 || fraction > 1)
        continue;
      const windowName = (bucket.window ?? "").trim();
      const name = [groupName, windowName].filter(Boolean).join(" · ") || "Quota";
      const resetRaw = bucket.resetTime ?? bucket.reset_time;
      const resetAt = isoOrUndefined(parseHubTimestamp(resetRaw));
      windows.push({
        name,
        remainingFraction: fraction,
        ...(resetAt ? { resetAt } : {}),
        ...(resetRaw ? { reset: resetRaw.slice(0, 64) } : {}),
      });
    }
  }
  return dedupeWindows(windows);
}

function dedupeWindows(windows: ProviderRateLimitWindow[]): ProviderRateLimitWindow[] {
  const byName = new Map<string, ProviderRateLimitWindow>();
  for (const window of windows) {
    const name = window.name.trim().slice(0, 64) || "Quota";
    if (!byName.has(name)) byName.set(name, { ...window, name });
  }
  return [...byName.values()];
}

export const cliproxyHubCredentialEntrySchema = z
  .object({
    id: z.string().max(500).optional(),
    auth_index: z.string().min(1).max(500),
    name: z.string().max(500).optional(),
    provider: z.string().max(120).optional(),
    type: z.string().max(120).optional(),
    label: z.string().max(500).optional(),
    email: z.string().max(500).optional(),
    status: z.string().max(120).optional(),
    disabled: z.boolean().optional(),
    unavailable: z.boolean().optional(),
    quota_plugin_id: z.string().max(200).optional(),
    quota: z
      .object({
        observed_at: z.string().max(200).optional(),
        signals: z.record(z.string(), z.string()).optional(),
      })
      .passthrough()
      .optional(),
    model_quotas: z
      .record(
        z.string(),
        z
          .object({
            observed_at: z.string().max(200).optional(),
            signals: z.record(z.string(), z.string()).optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();
export type CliProxyHubCredentialEntry = z.infer<typeof cliproxyHubCredentialEntrySchema>;

export interface CliProxyHubCredentialsResponse {
  observed_at?: string;
  files: unknown[];
}

/**
 * The provider-reported windows CLIProxyAPI already observed for an account. Account-level signals
 * are preferred; per-model signals are added under the model name when the account has none or when
 * they add a window the account level did not report.
 */
export function windowsFromCredentialEntry(entry: CliProxyHubCredentialEntry): {
  windows: ProviderRateLimitWindow[];
  observedAt?: string;
} {
  const provider = (entry.provider ?? entry.type ?? "").trim();
  const accountObservedAt = parseHubTimestamp(entry.quota?.observed_at);
  const windows = entry.quota?.signals
    ? windowsFromHubSignals(provider, entry.quota.signals, accountObservedAt)
    : [];
  const seen = new Set(windows.map((window) => window.name));
  let observedAt = isoOrUndefined(accountObservedAt);
  for (const [model, quota] of Object.entries(entry.model_quotas ?? {})) {
    const modelObservedAt = parseHubTimestamp(quota.observed_at);
    const modelWindows = quota.signals
      ? windowsFromHubSignals(provider, quota.signals, modelObservedAt)
      : [];
    for (const window of modelWindows) {
      const name = `${model}: ${window.name}`;
      if (seen.has(name)) continue;
      seen.add(name);
      windows.push({ ...window, name });
    }
    if (!observedAt && modelObservedAt) observedAt = isoOrUndefined(modelObservedAt);
  }
  return { windows: dedupeWindows(windows), ...(observedAt ? { observedAt } : {}) };
}
