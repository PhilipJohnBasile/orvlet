/**
 * Built-in browser browsing history (specs/browser-pane-refresh-2026-10.md, "Address bar history
 * and search fallback", row 1800). Pure types and helpers shared by Main, the renderer and settings.
 * The history holds only pages the user visited in their own tabs; agent tabs and temporary
 * sessions are never recorded.
 */
import { redactDownloadUrl } from "./browserSitePermissions.js";

export const MAX_BROWSER_HISTORY_ENTRIES = 2_000;
/** Visit times kept per page; older ones are dropped (the count keeps growing). */
export const MAX_BROWSER_HISTORY_VISITS_PER_ENTRY = 50;
export const MAX_BROWSER_HISTORY_TITLE_CHARS = 200;
export const BROWSER_HISTORY_SUGGESTION_LIMIT = 6;

export interface BrowserHistoryEntry {
  /** The page URL without credentials or fragment, query tokens redacted. */
  url: string;
  title: string;
  /** Total visits, including dropped ones. */
  visitCount: number;
  /** Newest visit times in ms, oldest first, at most MAX_BROWSER_HISTORY_VISITS_PER_ENTRY. */
  visits: number[];
}

export const BROWSER_HISTORY_RANGES = ["hour", "day", "week", "month", "all"] as const;
export type BrowserHistoryRange = (typeof BROWSER_HISTORY_RANGES)[number];

const RANGE_MS: Record<Exclude<BrowserHistoryRange, "all">, number> = {
  hour: 3_600_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
};

export function isBrowserHistoryRange(value: unknown): value is BrowserHistoryRange {
  return typeof value === "string" && (BROWSER_HISTORY_RANGES as readonly string[]).includes(value);
}

/** The URL a history entry is stored under, or null for a page that is never recorded. */
export function historyUrlFor(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  parsed.hash = "";
  parsed.username = "";
  parsed.password = "";
  const redacted = redactDownloadUrl(parsed.toString());
  return redacted || null;
}

export function lastVisitedAt(entry: BrowserHistoryEntry): number {
  return entry.visits.length > 0 ? entry.visits[entry.visits.length - 1]! : 0;
}

/** Adds one visit; returns the new list (newest first, capped). */
export function recordBrowserVisit(
  entries: readonly BrowserHistoryEntry[],
  visit: { url: string; title?: string; at: number },
): BrowserHistoryEntry[] {
  const url = historyUrlFor(visit.url);
  if (!url) return [...entries];
  const title = (visit.title ?? "").replace(/\s+/gu, " ").trim().slice(0, MAX_BROWSER_HISTORY_TITLE_CHARS);
  const existing = entries.find((entry) => entry.url === url);
  const updated: BrowserHistoryEntry = existing
    ? {
        url,
        title: title || existing.title,
        visitCount: existing.visitCount + 1,
        visits: [...existing.visits, visit.at].slice(-MAX_BROWSER_HISTORY_VISITS_PER_ENTRY),
      }
    : { url, title, visitCount: 1, visits: [visit.at] };
  return [updated, ...entries.filter((entry) => entry.url !== url)].slice(0, MAX_BROWSER_HISTORY_ENTRIES);
}

/** Updates the title of an already recorded page (the title often arrives after the navigation). */
export function setBrowserHistoryTitle(
  entries: readonly BrowserHistoryEntry[],
  input: { url: string; title: string },
): BrowserHistoryEntry[] {
  const url = historyUrlFor(input.url);
  const title = input.title.replace(/\s+/gu, " ").trim().slice(0, MAX_BROWSER_HISTORY_TITLE_CHARS);
  if (!url || !title) return [...entries];
  return entries.map((entry) => (entry.url === url ? { ...entry, title } : entry));
}

/** Removes visits inside the range (and the entries left without visits). */
export function removeBrowserHistoryRange(
  entries: readonly BrowserHistoryEntry[],
  range: BrowserHistoryRange,
  now: number,
): BrowserHistoryEntry[] {
  if (range === "all") return [];
  const cutoff = now - RANGE_MS[range];
  const result: BrowserHistoryEntry[] = [];
  for (const entry of entries) {
    const kept = entry.visits.filter((at) => at < cutoff);
    if (kept.length === entry.visits.length) {
      result.push(entry);
      continue;
    }
    if (kept.length === 0) continue;
    result.push({ ...entry, visits: kept, visitCount: Math.max(kept.length, entry.visitCount - (entry.visits.length - kept.length)) });
  }
  return result;
}

export function removeBrowserHistoryUrl(entries: readonly BrowserHistoryEntry[], url: string): BrowserHistoryEntry[] {
  return entries.filter((entry) => entry.url !== url);
}

function normalizeQuery(query: string): string[] {
  return query.toLowerCase().split(/\s+/u).filter(Boolean);
}

function displayUrl(url: string): string {
  return url.replace(/^https?:\/\//u, "").replace(/^www\./u, "").toLowerCase();
}

/** Entries matching every word of the query in the URL or title; used by settings search. */
export function searchBrowserHistory(entries: readonly BrowserHistoryEntry[], query: string): BrowserHistoryEntry[] {
  const words = normalizeQuery(query);
  if (words.length === 0) return [...entries];
  return entries.filter((entry) => {
    const haystack = `${entry.url.toLowerCase()} ${entry.title.toLowerCase()}`;
    return words.every((word) => haystack.includes(word));
  });
}

/**
 * Address-bar suggestions: pages whose address starts with the typed text rank first, then words
 * at the start of a title, then other matches; ties go to frequent, recent pages.
 */
export function suggestBrowserHistory(
  entries: readonly BrowserHistoryEntry[],
  query: string,
  limit = BROWSER_HISTORY_SUGGESTION_LIMIT,
): BrowserHistoryEntry[] {
  const typed = query.trim().toLowerCase();
  if (!typed) return [];
  const words = normalizeQuery(typed);
  const scored: Array<{ entry: BrowserHistoryEntry; score: number }> = [];
  for (const entry of entries) {
    const address = displayUrl(entry.url);
    const title = entry.title.toLowerCase();
    let score = 0;
    if (address.startsWith(typed.replace(/^https?:\/\//u, "").replace(/^www\./u, ""))) score = 3;
    else if (words.every((word) => title.split(/\s+/u).some((part) => part.startsWith(word)))) score = 2;
    else if (words.every((word) => address.includes(word) || title.includes(word))) score = 1;
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.entry.visitCount - a.entry.visitCount ||
      lastVisitedAt(b.entry) - lastVisitedAt(a.entry),
  );
  return scored.slice(0, Math.max(0, limit)).map((item) => item.entry);
}

export const DEFAULT_BROWSER_SEARCH_URL_TEMPLATE = "https://duckduckgo.com/?q=%s";

/** The web-search URL for text typed in the address bar. */
export function browserSearchUrl(query: string, template = DEFAULT_BROWSER_SEARCH_URL_TEMPLATE): string | null {
  const text = query.trim();
  if (!text || text.length > 2_000) return null;
  const url = template.replace("%s", encodeURIComponent(text));
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/** Parses a stored history file value; drops invalid entries. */
export function parseBrowserHistoryEntries(value: unknown): BrowserHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const result: BrowserHistoryEntry[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Partial<BrowserHistoryEntry>;
    const url = typeof item.url === "string" ? historyUrlFor(item.url) : null;
    if (!url || !Array.isArray(item.visits)) continue;
    const visits = item.visits.filter((at): at is number => typeof at === "number" && Number.isFinite(at)).slice(-MAX_BROWSER_HISTORY_VISITS_PER_ENTRY);
    if (visits.length === 0) continue;
    result.push({
      url,
      title: typeof item.title === "string" ? item.title.slice(0, MAX_BROWSER_HISTORY_TITLE_CHARS) : "",
      visitCount: typeof item.visitCount === "number" && item.visitCount >= visits.length ? Math.floor(item.visitCount) : visits.length,
      visits,
    });
  }
  return result.slice(0, MAX_BROWSER_HISTORY_ENTRIES);
}
