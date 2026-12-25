/**
 * Opt-in activity timeline (specs/browser-pane-refresh-2026-10.md, "Activity timeline", row 1829).
 * Pure model shared by Main, the Settings view and tests: what may be recorded (only apps and sites
 * the user includes, only while on and not paused), how events merge, how the searchable timeline
 * and the daily memories are derived, and what a delete removes. Nothing is recorded by default,
 * nothing is sent anywhere, and no screen content, typed text or page content is ever stored: an
 * event holds an app or site name, a window or page title and times.
 */

export const ACTIVITY_MAX_EVENTS = 5_000;
export const ACTIVITY_MAX_INCLUDED = 50;
export const ACTIVITY_DEFAULT_RETENTION_DAYS = 30;
export const ACTIVITY_MAX_RETENTION_DAYS = 365;
const MAX_TITLE_CHARS = 200;
/** Consecutive focus of the same app within this gap is one stretch. */
export const ACTIVITY_MERGE_GAP_MS = 2 * 60_000;

export type ActivityEventKind = "app-focus" | "site-visit";

export interface ActivityEvent {
  id: string;
  kind: ActivityEventKind;
  /** Epoch ms of the first moment. */
  at: number;
  /** Epoch ms of the last moment seen (an app stretch grows; a visit equals `at`). */
  until: number;
  /** The app name (app-focus) or the site host (site-visit), exactly as the user included it. */
  source: string;
  /** The window title (app-focus) or the page title (site-visit). */
  title?: string;
  /** The page address without query or fragment (site-visit). */
  url?: string;
  /** How many times the page was visited in this entry (site-visit). */
  count: number;
}

export interface ActivityPolicy {
  /** Off until the user turns it on. */
  enabled: boolean;
  /** The user paused recording; nothing is recorded and the setting stays on. */
  paused: boolean;
  /** App names or bundle ids the user included. */
  includedApps: string[];
  /** Site hosts the user included (a site includes its subdomains). */
  includedSites: string[];
  retentionDays: number;
}

export const DEFAULT_ACTIVITY_POLICY: ActivityPolicy = {
  enabled: false,
  paused: false,
  includedApps: [],
  includedSites: [],
  retentionDays: ACTIVITY_DEFAULT_RETENTION_DAYS,
};

function normalizeName(value: string): string {
  return value.trim().replace(/\.app$/iu, "").toLowerCase();
}

export function normalizeIncludedSite(value: string): string | null {
  const text = value.trim().toLowerCase();
  if (!text) return null;
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//u.test(text) ? text : `https://${text}`).hostname.replace(/^www\./u, "");
    return /^[a-z0-9.-]+$/u.test(host) && host.includes(".") || host === "localhost" ? host : null;
  } catch {
    return null;
  }
}

/** A policy read from storage or an update: bad values fall back, lists are normalized and bounded. */
export function normalizeActivityPolicy(value: unknown): ActivityPolicy {
  const input = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const apps = Array.isArray(input.includedApps) ? input.includedApps : [];
  const sites = Array.isArray(input.includedSites) ? input.includedSites : [];
  const uniqueApps: string[] = [];
  for (const app of apps) {
    if (typeof app !== "string" || !app.trim() || app.length > 256) continue;
    const trimmed = app.trim();
    if (!uniqueApps.some((entry) => normalizeName(entry) === normalizeName(trimmed))) uniqueApps.push(trimmed);
  }
  const uniqueSites: string[] = [];
  for (const site of sites) {
    const host = typeof site === "string" ? normalizeIncludedSite(site) : null;
    if (host && !uniqueSites.includes(host)) uniqueSites.push(host);
  }
  const retention = typeof input.retentionDays === "number" && Number.isFinite(input.retentionDays) ? Math.floor(input.retentionDays) : ACTIVITY_DEFAULT_RETENTION_DAYS;
  return {
    enabled: input.enabled === true,
    paused: input.paused === true,
    includedApps: uniqueApps.slice(0, ACTIVITY_MAX_INCLUDED),
    includedSites: uniqueSites.slice(0, ACTIVITY_MAX_INCLUDED),
    retentionDays: Math.min(ACTIVITY_MAX_RETENTION_DAYS, Math.max(1, retention)),
  };
}

export function isRecording(policy: ActivityPolicy): boolean {
  return policy.enabled && !policy.paused;
}

export function isAppIncluded(policy: ActivityPolicy, app: { name: string; bundleId?: string }): boolean {
  const names = new Set([normalizeName(app.name), ...(app.bundleId ? [normalizeName(app.bundleId)] : [])]);
  return policy.includedApps.some((entry) => names.has(normalizeName(entry)));
}

export function isSiteIncluded(policy: ActivityPolicy, host: string): boolean {
  const normalized = host.toLowerCase().replace(/^www\./u, "");
  return policy.includedSites.some((site) => normalized === site || normalized.endsWith(`.${site}`));
}

function cleanTitle(value: string | undefined): string | undefined {
  const text = (value ?? "").replace(/\s+/gu, " ").trim().slice(0, MAX_TITLE_CHARS);
  return text || undefined;
}

/** Scheme, host and path of a web page; null for anything else. Query and fragment are dropped. */
export function activityPageUrl(url: string): { host: string; url: string } | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return { host: parsed.hostname.toLowerCase().replace(/^www\./u, ""), url: `${parsed.protocol}//${parsed.host}${parsed.pathname}` };
  } catch {
    return null;
  }
}

export type ActivityObservation =
  | { kind: "app-focus"; name: string; bundleId?: string; windowTitle?: string; at: number }
  | { kind: "site-visit"; url: string; title?: string; at: number };

/**
 * Adds one observation if the policy allows it. Same app within the merge gap extends the stretch;
 * the same page visited again adds to its count. Returns the new list (newest first, bounded).
 */
export function recordActivity(
  events: readonly ActivityEvent[],
  policy: ActivityPolicy,
  observation: ActivityObservation,
  newId: () => string,
): ActivityEvent[] {
  if (!isRecording(policy)) return [...events];
  if (observation.kind === "app-focus") {
    if (!isAppIncluded(policy, observation)) return [...events];
    const source = observation.name.trim();
    const latest = events.find((event) => event.kind === "app-focus");
    const title = cleanTitle(observation.windowTitle);
    if (latest && normalizeName(latest.source) === normalizeName(source) && observation.at - latest.until <= ACTIVITY_MERGE_GAP_MS && observation.at >= latest.until) {
      return events.map((event) => (event.id === latest.id ? { ...event, until: observation.at, ...(title ? { title } : {}) } : event));
    }
    return [{ id: newId(), kind: "app-focus" as const, at: observation.at, until: observation.at, source, ...(title ? { title } : {}), count: 1 }, ...events].slice(0, ACTIVITY_MAX_EVENTS);
  }
  const page = activityPageUrl(observation.url);
  if (!page || !isSiteIncluded(policy, page.host)) return [...events];
  const title = cleanTitle(observation.title);
  const same = events.find((event) => event.kind === "site-visit" && event.url === page.url && observation.at - event.until <= ACTIVITY_MERGE_GAP_MS);
  if (same) {
    return events.map((event) => (event.id === same.id ? { ...event, until: observation.at, count: event.count + 1, ...(title ? { title } : {}) } : event));
  }
  return [{ id: newId(), kind: "site-visit" as const, at: observation.at, until: observation.at, source: page.host, url: page.url, ...(title ? { title } : {}), count: 1 }, ...events].slice(0, ACTIVITY_MAX_EVENTS);
}

/** Events newer than the retention window. */
export function pruneActivity(events: readonly ActivityEvent[], policy: ActivityPolicy, now: number): ActivityEvent[] {
  const cutoff = now - policy.retentionDays * 86_400_000;
  return events.filter((event) => event.until >= cutoff);
}

/** A timeline search: every word must appear in the source, title or address; newest first. */
export function searchActivity(events: readonly ActivityEvent[], query: string, limit = 200): ActivityEvent[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = words.length === 0 ? [...events] : events.filter((event) => {
    const haystack = `${event.source} ${event.title ?? ""} ${event.url ?? ""} ${event.kind === "app-focus" ? "app" : "website"}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
  return matches.sort((left, right) => right.until - left.until).slice(0, Math.max(0, limit));
}

export type ActivityDeleteScope =
  | { kind: "event"; id: string }
  | { kind: "source"; source: string }
  | { kind: "since"; since: number }
  | { kind: "all" };

export function deleteActivity(events: readonly ActivityEvent[], scope: ActivityDeleteScope): ActivityEvent[] {
  switch (scope.kind) {
    case "all":
      return [];
    case "event":
      return events.filter((event) => event.id !== scope.id);
    case "source":
      return events.filter((event) => normalizeName(event.source) !== normalizeName(scope.source));
    case "since":
      return events.filter((event) => event.until < scope.since);
  }
}

export interface ActivityMemory {
  /** `YYYY-MM-DD` (local time) plus the source. */
  id: string;
  day: string;
  source: string;
  kind: ActivityEventKind;
  text: string;
  /** Epoch ms of the last event the memory covers. */
  until: number;
}

function dayOf(at: number, offsetMinutes: number): string {
  return new Date(at - offsetMinutes * 60_000).toISOString().slice(0, 10);
}

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/**
 * Memories: one plain sentence per day and source, derived from the events with no model and no
 * network ("Used Xcode for 1 h 20 min (3 stretches)", "Visited docs.example.com 6 times: Guide,
 * Install"). They are searchable with the timeline and deleted with their events.
 */
export function activityMemories(events: readonly ActivityEvent[], timezoneOffsetMinutes = 0): ActivityMemory[] {
  const groups = new Map<string, ActivityEvent[]>();
  for (const event of events) {
    const key = `${dayOf(event.at, timezoneOffsetMinutes)}|${event.kind}|${normalizeName(event.source)}`;
    const list = groups.get(key) ?? [];
    list.push(event);
    groups.set(key, list);
  }
  const memories: ActivityMemory[] = [];
  for (const [key, list] of groups) {
    const [day = "", kind = ""] = key.split("|");
    const source = list[0]!.source;
    const until = Math.max(...list.map((event) => event.until));
    if (kind === "app-focus") {
      const total = list.reduce((sum, event) => sum + Math.max(0, event.until - event.at), 0);
      memories.push({ id: key, day, source, kind: "app-focus", until, text: `Used ${source} for ${duration(total)} (${list.length} ${list.length === 1 ? "stretch" : "stretches"})` });
    } else {
      const visits = list.reduce((sum, event) => sum + event.count, 0);
      const titles = [...new Set(list.map((event) => event.title).filter((title): title is string => Boolean(title)))].slice(0, 3);
      memories.push({ id: key, day, source, kind: "site-visit", until, text: `Visited ${source} ${visits} ${visits === 1 ? "time" : "times"}${titles.length ? `: ${titles.join(", ")}` : ""}` });
    }
  }
  return memories.sort((left, right) => right.day.localeCompare(left.day) || right.until - left.until);
}

export function searchActivityMemories(memories: readonly ActivityMemory[], query: string): ActivityMemory[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  return words.length === 0 ? [...memories] : memories.filter((memory) => words.every((word) => `${memory.text} ${memory.day}`.toLowerCase().includes(word)));
}

export interface ActivityTimelineState {
  policy: ActivityPolicy;
  /** True while the timeline is recording now: on, not paused, with something included. */
  recording: boolean;
  eventCount: number;
}

/** What the Settings view shows: the state, the matching events and the derived memories. */
export interface ActivityTimelineView {
  state: ActivityTimelineState;
  events: ActivityEvent[];
  memories: ActivityMemory[];
}

/** Validates a delete scope from a renderer. */
export function parseActivityDeleteScope(value: unknown): ActivityDeleteScope | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const scope = value as Record<string, unknown>;
  if (scope.kind === "all") return { kind: "all" };
  if (scope.kind === "event" && typeof scope.id === "string" && scope.id.length <= 100) return { kind: "event", id: scope.id };
  if (scope.kind === "source" && typeof scope.source === "string" && scope.source.length > 0 && scope.source.length <= 300) return { kind: "source", source: scope.source };
  if (scope.kind === "since" && typeof scope.since === "number" && Number.isFinite(scope.since)) return { kind: "since", since: scope.since };
  return undefined;
}
