/**
 * Chronicle, local screen memory (specs/chronicle-screen-memory.md): settings bounds, the entry
 * shape, capture filters and search. Pure; the store's file access is in chronicle-node.ts.
 */
import { findSecretSpans } from "./privacy-filter/secret-patterns.js";
import { redactSecretText } from "./secret-text-redaction.js";

export const CHRONICLE_DEFAULT_INTERVAL_SECONDS = 60;
export const CHRONICLE_MIN_INTERVAL_SECONDS = 30;
export const CHRONICLE_MAX_INTERVAL_SECONDS = 600;
export const CHRONICLE_DEFAULT_RETENTION_DAYS = 7;
export const CHRONICLE_MAX_RETENTION_DAYS = 30;
export const CHRONICLE_MAX_EXCLUDED_APPS = 100;
export const CHRONICLE_MIN_TEXT_CHARS = 20;
export const CHRONICLE_MAX_TEXT_CHARS = 20_000;
export const CHRONICLE_REDACTION_MARKER = "[redacted]";

export interface ChronicleEntry {
  id: string;
  capturedAt: number;
  app: string;
  bundleId?: string;
  windowTitle?: string;
  text: string;
}

export type ChronicleStatus =
  | { state: "off" }
  | { state: "on"; lastCaptureAt?: number; entriesToday: number }
  | { state: "permission-missing" }
  | { state: "unavailable"; reason: string };

export interface ChronicleSettings {
  enabled: boolean;
  intervalSeconds: number;
  retentionDays: number;
  excludedApps: string[];
  /** Record windows of web browsers (private windows then detected by title only). Default off. */
  recordBrowsers: boolean;
}

/** What Chronicle and the demonstration recorder skip (specs/chronicle-screen-memory.md). */
export type ChronicleWindowPolicy = Pick<ChronicleSettings, "excludedApps" | "recordBrowsers">;

/** Web browsers by bundle id (lowercase). Their private windows cannot be detected reliably. */
export const CHRONICLE_BROWSER_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.apple.safari",
  "com.apple.safaritechnologypreview",
  "com.google.chrome",
  "com.google.chrome.beta",
  "com.google.chrome.dev",
  "com.google.chrome.canary",
  "org.chromium.chromium",
  "company.thebrowser.browser",
  "com.microsoft.edgemac",
  "com.microsoft.edgemac.beta",
  "com.microsoft.edgemac.dev",
  "com.brave.browser",
  "com.operasoftware.opera",
  "com.vivaldi.vivaldi",
  "org.mozilla.firefox",
  "org.mozilla.firefoxdeveloperedition",
  "org.mozilla.nightly",
  "com.kagi.kagimacos",
  "app.zen-browser.zen",
  "com.duckduckgo.macos.browser",
  "com.sigmaos.sigmaos.macos",
]);
const BROWSER_NAMES = new Set(["safari", "google chrome", "chromium", "arc", "microsoft edge", "brave browser", "opera", "vivaldi", "firefox", "orion", "zen", "duckduckgo", "sigmaos"]);

export function isBrowserApp(app: { name: string; bundleId?: string }): boolean {
  if (app.bundleId && CHRONICLE_BROWSER_BUNDLE_IDS.has(app.bundleId.toLowerCase())) return true;
  return BROWSER_NAMES.has(app.name.toLowerCase().replace(/\.app$/u, ""));
}

/** Why a window is not recorded, or null when it may be. */
export function chronicleSkipReason(
  window: { app: string; bundleId?: string; windowTitle?: string },
  policy: ChronicleWindowPolicy,
): "excluded" | "browser" | "private" | null {
  const app = { name: window.app, ...(window.bundleId ? { bundleId: window.bundleId } : {}) };
  if (isChronicleExcludedApp(app, policy.excludedApps)) return "excluded";
  if (isBrowserApp(app) && !policy.recordBrowsers) return "browser";
  if (isPrivateWindowTitle(window.windowTitle)) return "private";
  return null;
}

/** ChronicleSearch result bounds. */
export const CHRONICLE_SEARCH_DEFAULT_LIMIT = 5;
export const CHRONICLE_SEARCH_MAX_LIMIT = 20;
export const CHRONICLE_SEARCH_EXCERPT_MAX_CHARS = 2_000;
export const CHRONICLE_SEARCH_RESULT_MAX_CHARS = 8_000;

export function clampChronicleSettings(input: {
  chronicleEnabled?: boolean;
  chronicleIntervalSeconds?: number;
  chronicleRetentionDays?: number;
  chronicleExcludedApps?: string[];
  chronicleRecordBrowsers?: boolean;
}): ChronicleSettings {
  const interval = Math.round(input.chronicleIntervalSeconds ?? CHRONICLE_DEFAULT_INTERVAL_SECONDS);
  const retention = Math.round(input.chronicleRetentionDays ?? CHRONICLE_DEFAULT_RETENTION_DAYS);
  return {
    enabled: input.chronicleEnabled === true,
    intervalSeconds: Math.min(CHRONICLE_MAX_INTERVAL_SECONDS, Math.max(CHRONICLE_MIN_INTERVAL_SECONDS, interval)),
    retentionDays: Math.min(CHRONICLE_MAX_RETENTION_DAYS, Math.max(1, retention)),
    excludedApps: (input.chronicleExcludedApps ?? []).map((app) => app.trim()).filter(Boolean).slice(0, CHRONICLE_MAX_EXCLUDED_APPS),
    recordBrowsers: input.chronicleRecordBrowsers === true,
  };
}

const PRIVATE_WINDOW = /\b(private browsing|private window|incognito|inprivate)\b|—\s*private\b|\(private\)/iu;

/** A window title that marks private browsing. */
export function isPrivateWindowTitle(title: string | undefined): boolean {
  return title !== undefined && PRIVATE_WINDOW.test(title);
}

/** Whether an app is on the user's never-record list (name or bundle id, case-insensitive). */
export function isChronicleExcludedApp(app: { name: string; bundleId?: string }, excluded: readonly string[]): boolean {
  const name = app.name.toLowerCase().replace(/\.app$/u, "");
  const bundle = app.bundleId?.toLowerCase();
  return excluded.some((entry) => {
    const value = entry.trim().toLowerCase().replace(/\.app$/u, "");
    return value.length > 0 && (value === name || value === bundle);
  });
}

/** Replaces secret-shaped values; returns the text to store, or null when it is too short. */
/** Replaces secret-shaped values (privacy filter spans and the shared token shapes). */
/**
 * Replaces each secret span with the marker. Rules report duplicate and overlapping spans, so they
 * are merged first: replacing them one by one would cut text after a span (or, for a short span
 * nested in a longer one, leave part of the longer one) once an earlier replacement shifted the text.
 */
export function replaceChronicleSecretSpans(text: string, spans: ReadonlyArray<{ start: number; end: number }>): string {
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of [...spans].filter((s) => s.end > s.start).sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ start: span.start, end: span.end });
  }
  let out = text;
  for (let index = merged.length - 1; index >= 0; index -= 1) {
    const span = merged[index]!;
    out = `${out.slice(0, span.start)}${CHRONICLE_REDACTION_MARKER}${out.slice(span.end)}`;
  }
  return out;
}

const CREDENTIAL_HEADER = /((?:Proxy-)?Authorization|Set-Cookie|Cookie)[ \t]*:[ \t]*/giu;
const QUOTE_CLOSERS: Readonly<Record<string, string>> = { '"': '"', "'": "'", "“": "”", "‘": "’" };
const HEADER_SENTINEL_OPEN = "";
const HEADER_SENTINEL_CLOSE = "";
const HEADER_SENTINEL = /(\d+)/gu;

/** Index of the quote that closes a string opened by `opener`, on the same line; -1 when none. */
function closingQuoteIndex(text: string, from: number, opener: string): number {
  const closer = QUOTE_CLOSERS[opener]!;
  const escapes = opener === '"' || opener === "'";
  for (let index = from; index < text.length; index += 1) {
    const character = text[index]!;
    if (character === "\n" || character === "\r") return -1;
    if (escapes && character === "\\") index += 1;
    else if (character === closer) return index;
  }
  return -1;
}

/**
 * The shared redaction replaces a credential header through the end of its line. A header that
 * starts a quoted string on screen (`curl -H "Authorization: Bearer …" https://…`) ends at the
 * closing quote, so only its value is replaced and the rest of the line stays searchable
 * (specs/chronicle-screen-memory.md, step 4). Those headers are swapped for sentinels the shared
 * rules never match, then restored as `Name: [redacted]`. Unquoted headers keep the shared rule.
 */
function redactQuotedCredentialHeaders(text: string, redactRest: (text: string) => string): string {
  if (text.includes(HEADER_SENTINEL_OPEN) || text.includes(HEADER_SENTINEL_CLOSE)) return redactRest(text);
  const headers: string[] = [];
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(CREDENTIAL_HEADER)) {
    const start = match.index!;
    if (start < cursor) continue;
    const opener = text[start - 1];
    if (!opener || !(opener in QUOTE_CLOSERS)) continue;
    const valueStart = start + match[0].length;
    const close = closingQuoteIndex(text, valueStart, opener);
    if (close <= valueStart) continue;
    out += `${text.slice(cursor, start)}${HEADER_SENTINEL_OPEN}${headers.length}${HEADER_SENTINEL_CLOSE}`;
    headers.push(`${match[1]}: ${CHRONICLE_REDACTION_MARKER}`);
    cursor = close;
  }
  if (headers.length === 0) return redactRest(text);
  out += text.slice(cursor);
  return redactRest(out).replace(HEADER_SENTINEL, (sentinel, index: string) => headers[Number(index)] ?? "");
}

export function redactChronicleText(raw: string): string {
  const text = replaceChronicleSecretSpans(raw, findSecretSpans(raw));
  return redactQuotedCredentialHeaders(text, (rest) =>
    redactSecretText(rest).replaceAll("[REDACTED]", CHRONICLE_REDACTION_MARKER),
  );
}

export function prepareChronicleText(raw: string): string | null {
  const text = redactChronicleText(raw.replace(/\r\n?/gu, "\n").trim());
  if (text.length < CHRONICLE_MIN_TEXT_CHARS) return null;
  return text.length > CHRONICLE_MAX_TEXT_CHARS ? text.slice(0, CHRONICLE_MAX_TEXT_CHARS) : text;
}

/** `YYYY-MM-DD` of a timestamp in local time, the store's file name. */
export function chronicleDayKey(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export interface ChronicleSearchOptions {
  query: string;
  app?: string;
  sinceMs: number;
  limit: number;
}

export interface ChronicleSearchHit {
  entry: ChronicleEntry;
  /** Matching lines with two lines of context before and after. */
  excerpt: string;
}

/** Entries containing every query word (case-insensitive), newest first. */
export function searchChronicleEntries(entries: readonly ChronicleEntry[], options: ChronicleSearchOptions): ChronicleSearchHit[] {
  const words = options.query.toLowerCase().split(/\s+/u).filter(Boolean);
  const app = options.app?.trim().toLowerCase();
  const hits: ChronicleSearchHit[] = [];
  const sorted = [...entries].sort((a, b) => b.capturedAt - a.capturedAt);
  for (const entry of sorted) {
    if (entry.capturedAt < options.sinceMs) continue;
    if (app && entry.app.toLowerCase() !== app && entry.bundleId?.toLowerCase() !== app) continue;
    const haystack = `${entry.windowTitle ?? ""}\n${entry.text}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    const lines = entry.text.split("\n");
    const keep = new Set<number>();
    lines.forEach((line, index) => {
      if (words.some((word) => line.toLowerCase().includes(word))) {
        for (let near = Math.max(0, index - 2); near <= Math.min(lines.length - 1, index + 2); near += 1) keep.add(near);
      }
    });
    const excerpt = [...keep]
      .sort((a, b) => a - b)
      .map((index) => lines[index])
      .join("\n");
    hits.push({ entry, excerpt: excerpt || lines.slice(0, 3).join("\n") });
    if (hits.length >= options.limit) break;
  }
  return hits;
}

/**
 * Whether a settings patch changes Chronicle: every Chronicle field counts, including "Record web
 * browsers", so a change applies at once rather than after a restart.
 */
export function isChronicleSettingsPatch(patch: {
  chronicleEnabled?: unknown;
  chronicleIntervalSeconds?: unknown;
  chronicleRetentionDays?: unknown;
  chronicleExcludedApps?: unknown;
  chronicleRecordBrowsers?: unknown;
}): boolean {
  return (
    patch.chronicleEnabled !== undefined ||
    patch.chronicleIntervalSeconds !== undefined ||
    patch.chronicleRetentionDays !== undefined ||
    patch.chronicleExcludedApps !== undefined ||
    patch.chronicleRecordBrowsers !== undefined
  );
}
