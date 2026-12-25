/**
 * Browser memory (specs/browser-memory.md, parity row 1519): an opt-in, local record of pages the
 * user visited in Orvlet's built-in browser on sites they selected, searchable by the agent only
 * while it is on. Pure types and helpers shared by settings, Main, the renderer and the agent.
 */
import { browserSiteOrigin } from "./browserSitePermissions.js";
import { redactChronicleText } from "./chronicle.js";

export const BROWSER_MEMORY_MAX_SITES = 200;
export const BROWSER_MEMORY_DEFAULT_RETENTION_DAYS = 30;
export const BROWSER_MEMORY_MAX_RETENTION_DAYS = 90;
export const BROWSER_MEMORY_MAX_TITLE_CHARS = 300;
export const BROWSER_MEMORY_MAX_EXCERPT_CHARS = 2_000;
export const BROWSER_MEMORY_MAX_ENTRIES = 5_000;
export const BROWSER_MEMORY_SEARCH_DEFAULT_LIMIT = 8;
export const BROWSER_MEMORY_SEARCH_MAX_LIMIT = 30;

export interface BrowserMemorySettings {
  enabled: boolean;
  /** Origins (`https://host[:port]`) whose pages are remembered and shown to the agent. */
  sites: string[];
  retentionDays: number;
}

export interface BrowserMemoryEntry {
  id: string;
  visitedAt: number;
  /** The page's origin, the per-site key. */
  origin: string;
  /** Origin and path only: no user name, password, query or fragment. */
  url: string;
  title: string;
  /** A redacted excerpt of the page text. */
  excerpt: string;
}

/** What Main writes for the agent: the switch, the visible sites and the retention. */
export interface BrowserMemoryPolicy {
  enabled: boolean;
  sites: string[];
  retentionDays: number;
}

export type BrowserMemoryStatus = { state: "off" } | { state: "on"; sites: number; entries: number; lastVisitAt?: number };

/** Normalizes a site entry the user typed (`example.com`, `https://example.com/x`) to an origin. */
export function normalizeBrowserMemorySite(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  return browserSiteOrigin(withScheme);
}

export function normalizeBrowserMemorySites(values: readonly string[]): string[] {
  const sites: string[] = [];
  for (const value of values) {
    const site = normalizeBrowserMemorySite(value);
    if (site && !sites.includes(site)) sites.push(site);
    if (sites.length >= BROWSER_MEMORY_MAX_SITES) break;
  }
  return sites;
}

/** The address kept for a page: origin and path, without credentials, query or fragment. */
export function browserMemoryUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.origin.toLowerCase()}${url.pathname}`;
  } catch {
    return null;
  }
}

export type BrowserMemorySkipReason = "off" | "not-web" | "site-not-selected" | "agent-tab" | "private";

/**
 * Why a page must not be remembered, or null. A page is remembered only while browser memory is
 * on, on a selected site, in a tab the user controls (never an agent's tab) and outside a
 * temporary chat (a private session).
 */
export function browserMemorySkipReason(
  page: { url: string; userControlled: boolean; privateSession: boolean },
  settings: Pick<BrowserMemorySettings, "enabled" | "sites">,
): BrowserMemorySkipReason | null {
  if (!settings.enabled) return "off";
  if (page.privateSession) return "private";
  if (!page.userControlled) return "agent-tab";
  const origin = browserSiteOrigin(page.url);
  if (!origin) return "not-web";
  if (!settings.sites.includes(origin)) return "site-not-selected";
  return null;
}

export function prepareBrowserMemoryText(raw: string, max: number): string {
  const text = redactChronicleText(raw.replace(/\s+/gu, " ").trim());
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Entries the agent may see now: on, a visible site, within retention. */
export function visibleBrowserMemoryEntries(entries: readonly BrowserMemoryEntry[], policy: BrowserMemoryPolicy | null, now: number): BrowserMemoryEntry[] {
  if (!policy?.enabled) return [];
  const since = now - policy.retentionDays * 24 * 60 * 60 * 1000;
  return entries.filter((entry) => policy.sites.includes(entry.origin) && entry.visitedAt >= since);
}

/** Entries whose title, address or excerpt contain every word of the query, newest first. */
export function searchBrowserMemoryEntries(
  entries: readonly BrowserMemoryEntry[],
  options: { query: string; site?: string; limit: number },
): BrowserMemoryEntry[] {
  const words = options.query.toLowerCase().split(/\s+/u).filter((word) => word.length > 0);
  const site = options.site ? normalizeBrowserMemorySite(options.site) : null;
  return [...entries]
    .filter((entry) => !site || entry.origin === site)
    .filter((entry) => {
      const haystack = `${entry.title}\n${entry.url}\n${entry.excerpt}`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    })
    .sort((left, right) => right.visitedAt - left.visitedAt)
    .slice(0, options.limit);
}

const BLOCK = /<browser_memory id="([0-9a-f-]{36})"[^>]*>[\s\S]*?<\/browser_memory>/gu;

export const BROWSER_MEMORY_REVOKED_TEXT =
  "The user deleted or hid this browser memory after it was found. Do not rely on it.";

/** Replaces blocks of entries that are no longer visible, so a running task stops carrying them. */
export function redactRevokedBrowserMemoryBlocks(text: string, visibleIds: ReadonlySet<string>): { text: string; changed: boolean } {
  if (!text.includes("<browser_memory ")) return { text, changed: false };
  let changed = false;
  const next = text.replace(BLOCK, (block, id: string) => {
    if (visibleIds.has(id)) return block;
    changed = true;
    return `<browser_memory_revoked id="${id}">${BROWSER_MEMORY_REVOKED_TEXT}</browser_memory_revoked>`;
  });
  return { text: next, changed };
}

/** Bodies (title, address, excerpt lines) of the blocks `redactRevokedBrowserMemoryBlocks` would revoke. */
export function revokedBrowserMemoryBlockBodies(text: string, visibleIds: ReadonlySet<string>): string[] {
  if (!text.includes("<browser_memory ")) return [];
  const bodies: string[] = [];
  for (const match of text.matchAll(BLOCK)) {
    if (visibleIds.has(match[1]!)) continue;
    const block = match[0];
    bodies.push(block.slice(block.indexOf(">") + 1, block.lastIndexOf("</browser_memory>")).trim());
  }
  return bodies;
}

const QUOTE_SHINGLE_WORDS = 6;
const QUOTE_MIN_TITLE_CHARS = 12;

function quoteWords(text: string): string[] {
  return text.toLowerCase().normalize("NFKC").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * What identifies a quote of a revoked page in a later message: its address, its title (when long
 * enough to be specific) and every run of six words of its title and excerpt.
 */
export function browserMemoryQuoteFingerprints(body: string): { phrases: string[]; shingles: Set<string> } {
  const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
  const phrases = lines.filter((line, index) => (index === 1 && /^https?:\/\//u.test(line)) || (index === 0 && line.length >= QUOTE_MIN_TITLE_CHARS));
  const shingles = new Set<string>();
  const words = quoteWords(lines.filter((line) => !/^https?:\/\//u.test(line)).join(" "));
  for (let index = 0; index + QUOTE_SHINGLE_WORDS <= words.length; index += 1) {
    shingles.add(words.slice(index, index + QUOTE_SHINGLE_WORDS).join(" "));
  }
  return { phrases, shingles };
}

/** Whether `text` quotes a revoked page: its address, its title or six consecutive words of it. */
export function quotesRevokedBrowserMemory(text: string, fingerprints: ReadonlyArray<{ phrases: string[]; shingles: Set<string> }>): boolean {
  if (fingerprints.length === 0 || !text) return false;
  const lower = text.toLowerCase();
  const words = quoteWords(text);
  return fingerprints.some((fingerprint) => {
    if (fingerprint.phrases.some((phrase) => lower.includes(phrase.toLowerCase()))) return true;
    for (let index = 0; index + QUOTE_SHINGLE_WORDS <= words.length; index += 1) {
      if (fingerprint.shingles.has(words.slice(index, index + QUOTE_SHINGLE_WORDS).join(" "))) return true;
    }
    return false;
  });
}

export const BROWSER_MEMORY_QUOTE_REVOKED_TEXT =
  "[Removed: this text quoted browser memory the user deleted or hid.]";

/** The service settings from stored app settings (missing fields take their defaults). */
export function browserMemorySettingsFrom(input: {
  browserMemoryEnabled?: boolean;
  browserMemorySites?: readonly string[];
  browserMemoryRetentionDays?: number;
}): BrowserMemorySettings {
  const retention = input.browserMemoryRetentionDays;
  return {
    enabled: input.browserMemoryEnabled === true,
    sites: normalizeBrowserMemorySites(input.browserMemorySites ?? []),
    retentionDays:
      typeof retention === "number" && Number.isInteger(retention) && retention >= 1
        ? Math.min(BROWSER_MEMORY_MAX_RETENTION_DAYS, retention)
        : BROWSER_MEMORY_DEFAULT_RETENTION_DAYS,
  };
}
