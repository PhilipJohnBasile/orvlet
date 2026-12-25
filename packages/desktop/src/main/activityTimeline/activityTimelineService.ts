/**
 * Main-process owner of the opt-in activity timeline (specs/browser-pane-refresh-2026-10.md, row
 * 1829). The pure policy and derivations live in shared (`activity-timeline`); this keeps the policy
 * and events in `activity-timeline.json` (atomic write, user data folder only), applies observations
 * from the built-in browser and the frontmost app, and answers the Settings view. No Electron import.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  activityMemories,
  deleteActivity,
  isRecording,
  normalizeActivityPolicy,
  pruneActivity,
  recordActivity,
  searchActivity,
  searchActivityMemories,
  type ActivityDeleteScope,
  type ActivityEvent,
  type ActivityObservation,
  type ActivityPolicy,
  type ActivityTimelineState,
  type ActivityTimelineView,
} from "@orvlet/shared";

export interface ActivityTimelineService {
  state(): ActivityTimelineState;
  subscribe?(listener: (state: ActivityTimelineState) => void): () => void;
  setPolicy(patch: Partial<ActivityPolicy>): Promise<ActivityTimelineState>;
  recordSiteVisit(visit: { url: string; title?: string }): void;
  /** The app in front now, or null when none can be read; recorded only if the user included it. */
  observeApp(app: { name: string; bundleId?: string; windowTitle?: string } | null): void;
  view(query?: { text?: string; limit?: number }): ActivityTimelineView;
  delete(scope: ActivityDeleteScope): Promise<ActivityTimelineState>;
  flush(): Promise<void>;
}

export async function createActivityTimelineService(options: {
  filePath: string;
  now?: () => number;
  newId?: () => string;
  onChanged?: () => void;
  logger?: { warn(message: string): void };
}): Promise<ActivityTimelineService> {
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUUID;
  let policy = normalizeActivityPolicy(undefined);
  let events: ActivityEvent[] = [];
  try {
    const parsed = JSON.parse(await readFile(options.filePath, "utf8")) as { policy?: unknown; events?: unknown };
    policy = normalizeActivityPolicy(parsed.policy);
    events = Array.isArray(parsed.events) ? (parsed.events as ActivityEvent[]).filter(isEvent) : [];
  } catch {
    // No file yet, or an unreadable one: start empty and off (nothing is recorded by default).
  }
  events = pruneActivity(events, policy, now());

  const listeners = new Set<(next: ActivityTimelineState) => void>();
  const notifyListeners = (): void => {
    const snapshot = state();
    for (const listener of listeners) listener(snapshot);
  };
  let writing: Promise<void> = Promise.resolve();
  const persist = (): void => {
    options.onChanged?.();
    const snapshot = JSON.stringify({ version: 1, policy, events });
    writing = writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(options.filePath), { recursive: true });
        const temporary = `${options.filePath}.${process.pid}.tmp`;
        await writeFile(temporary, snapshot, { encoding: "utf8", mode: 0o600 });
        await rename(temporary, options.filePath);
      })
      .catch((error: unknown) => options.logger?.warn(`[activity-timeline] saving failed: ${String(error)}`));
  };
  const state = (): ActivityTimelineState => ({
    policy: { ...policy, includedApps: [...policy.includedApps], includedSites: [...policy.includedSites] },
    recording: isRecording(policy) && (policy.includedApps.length > 0 || policy.includedSites.length > 0),
    eventCount: events.length,
  });
  const observe = (observation: ActivityObservation): void => {
    const next = recordActivity(events, policy, observation, newId);
    if (next.length === events.length && next.every((event, index) => event === events[index])) return;
    events = next;
    persist();
  };

  return {
    state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async setPolicy(patch) {
      policy = normalizeActivityPolicy({ ...policy, ...patch });
      events = pruneActivity(events, policy, now());
      notifyListeners();
      persist();
      await writing;
      return state();
    },
    recordSiteVisit: (visit) => observe({ kind: "site-visit", url: visit.url, ...(visit.title ? { title: visit.title } : {}), at: now() }),
    observeApp(app) {
      if (!app) return;
      observe({ kind: "app-focus", name: app.name, ...(app.bundleId ? { bundleId: app.bundleId } : {}), ...(app.windowTitle ? { windowTitle: app.windowTitle } : {}), at: now() });
    },
    view(query = {}) {
      const text = query.text ?? "";
      return {
        state: state(),
        events: searchActivity(events, text, query.limit ?? 200),
        memories: searchActivityMemories(activityMemories(events, new Date(now()).getTimezoneOffset()), text).slice(0, 200),
      };
    },
    async delete(scope) {
      events = deleteActivity(events, scope);
      persist();
      await writing;
      return state();
    },
    flush: () => writing.catch(() => undefined),
  };
}

function isEvent(value: unknown): value is ActivityEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Partial<ActivityEvent>;
  return (
    typeof event.id === "string" &&
    (event.kind === "app-focus" || event.kind === "site-visit") &&
    typeof event.at === "number" &&
    typeof event.until === "number" &&
    typeof event.source === "string" &&
    typeof event.count === "number"
  );
}
