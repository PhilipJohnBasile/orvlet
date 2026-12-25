// Settle and snooze (specs/settle-snooze.md, rows 3179 and 3180). A settled or snoozed task is hidden
// from the active list but never deleted; snoozed tasks wake at their time without any message.
// Presentation state of this window's profile, kept in local storage and keyed by task entity key.
import { create } from "zustand";
import type { BrowserStorageLike } from "@/lib/browserEnvironment.js";
import { getSafeLocalStorage } from "@/lib/browserEnvironment.js";

export const TASK_REST_STORAGE_KEY = "orvlet-sidebar-task-rest";
export const TASK_UNDO_WINDOW_MS = 5000;
export const AUTO_SETTLE_DEFAULT_IDLE_DAYS = 3;
export const AUTO_SETTLE_MIN_IDLE_DAYS = 1;
export const AUTO_SETTLE_MAX_IDLE_DAYS = 365;
const MAX_ENTRIES = 2000;
const DAY_MS = 86_400_000;

export interface TaskRestEntry {
  /** When the task was settled; absent when only snoozed. */
  settledAt?: number;
  /** When the task was snoozed (epoch ms); the early-wake baseline for a newer user message. */
  snoozedAt?: number;
  /** Wake time of a snoozed task (epoch ms). */
  snoozedUntil?: number;
  /** Why the wake time was chosen, for the shelf label. */
  snoozeReason?: "time" | "limit-reset";
  /** The user opted this task out of auto-settle. */
  autoSettleDisabled?: boolean;
}

export interface TaskRestSettings {
  autoSettleEnabled: boolean;
  autoSettleIdleDays: number;
  /** Keep tasks whose linked pull request is still open out of idle settling. */
  autoSettleKeepOpenPr: boolean;
}

export interface TaskRestData {
  entries: Record<string, TaskRestEntry>;
  settings: TaskRestSettings;
}

export const DEFAULT_TASK_REST_SETTINGS: TaskRestSettings = {
  autoSettleEnabled: false,
  autoSettleIdleDays: AUTO_SETTLE_DEFAULT_IDLE_DAYS,
  autoSettleKeepOpenPr: false,
};

export function clampAutoSettleIdleDays(value: unknown): number {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : AUTO_SETTLE_DEFAULT_IDLE_DAYS;
  return Math.min(AUTO_SETTLE_MAX_IDLE_DAYS, Math.max(AUTO_SETTLE_MIN_IDLE_DAYS, number));
}

function finiteTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

export function sanitizeTaskRest(value: unknown): TaskRestData {
  const empty: TaskRestData = { entries: {}, settings: DEFAULT_TASK_REST_SETTINGS };
  if (!value || typeof value !== "object") return empty;
  const raw = value as { entries?: unknown; settings?: unknown };
  const entries: Record<string, TaskRestEntry> = {};
  if (raw.entries && typeof raw.entries === "object") {
    for (const [key, item] of Object.entries(raw.entries as Record<string, unknown>).slice(-MAX_ENTRIES)) {
      if (!key.includes("::") || !item || typeof item !== "object") continue;
      const source = item as Record<string, unknown>;
      const entry: TaskRestEntry = {};
      const settledAt = finiteTime(source.settledAt);
      const snoozedAt = finiteTime(source.snoozedAt);
      const snoozedUntil = finiteTime(source.snoozedUntil);
      if (settledAt) entry.settledAt = settledAt;
      if (snoozedUntil) entry.snoozedUntil = snoozedUntil;
      if (snoozedUntil && snoozedAt) entry.snoozedAt = snoozedAt;
      if (snoozedUntil && (source.snoozeReason === "time" || source.snoozeReason === "limit-reset")) {
        entry.snoozeReason = source.snoozeReason;
      }
      if (source.autoSettleDisabled === true) entry.autoSettleDisabled = true;
      if (Object.keys(entry).length > 0) entries[key] = entry;
    }
  }
  const settings = raw.settings && typeof raw.settings === "object" ? (raw.settings as Record<string, unknown>) : {};
  return {
    entries,
    settings: {
      autoSettleEnabled: settings.autoSettleEnabled === true,
      autoSettleIdleDays: clampAutoSettleIdleDays(settings.autoSettleIdleDays),
      autoSettleKeepOpenPr: settings.autoSettleKeepOpenPr === true,
    },
  };
}

/** A settled task rests until the user un-settles it; a snoozed one until its wake time. */
export function isTaskResting(entry: TaskRestEntry | undefined, now: number): boolean {
  if (!entry) return false;
  if (entry.settledAt !== undefined) return true;
  return entry.snoozedUntil !== undefined && entry.snoozedUntil > now;
}

/**
 * Why a snoozed task wakes before its time (row 3179): it waits for an approval or an answer, it
 * failed, or the user wrote to it after it was snoozed. An unread finished result alone never wakes
 * it, a settled task never wakes early, and an entry stored before `snoozedAt` existed has no
 * user-message baseline. Pure; the clock supplies the attention level and message time.
 */
export function snoozeEarlyWakeReason(
  entry: TaskRestEntry | undefined,
  input: { attentionLevel: "waiting" | "error" | "unread" | "none"; lastUserMessageAt?: number },
): "attention" | "user-message" | null {
  if (!entry || entry.settledAt !== undefined || entry.snoozedUntil === undefined) return null;
  if (input.attentionLevel === "waiting" || input.attentionLevel === "error") return "attention";
  if (
    entry.snoozedAt !== undefined &&
    input.lastUserMessageAt !== undefined &&
    input.lastUserMessageAt > entry.snoozedAt
  ) {
    return "user-message";
  }
  return null;
}

export type SnoozePresetId = "one-hour" | "this-evening" | "tomorrow-morning" | "next-week";

/** Wake times of the menu presets, in the user's local time. */
export function snoozePresetTime(preset: SnoozePresetId, now: number): number {
  const date = new Date(now);
  if (preset === "one-hour") return now + 3_600_000;
  if (preset === "this-evening") {
    const evening = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 18, 0, 0, 0).getTime();
    return evening > now + 60_000 ? evening : new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 18, 0, 0, 0).getTime();
  }
  if (preset === "tomorrow-morning") {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 9, 0, 0, 0).getTime();
  }
  const daysToMonday = ((8 - date.getDay()) % 7) || 7;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + daysToMonday, 9, 0, 0, 0).getTime();
}

/** The next time a provider limit resets, from the provider-reported windows; undefined when none is known. */
export function nextLimitResetAt(
  providers: ReadonlyArray<{ retryAfterAt?: string; windows: ReadonlyArray<{ resetAt?: string; remaining?: number }> }>,
  now: number,
): number | undefined {
  let blocked: number | undefined;
  let any: number | undefined;
  for (const provider of providers) {
    const retry = provider.retryAfterAt ? Date.parse(provider.retryAfterAt) : Number.NaN;
    if (Number.isFinite(retry) && retry > now) blocked = Math.max(blocked ?? 0, retry);
    for (const window of provider.windows) {
      const reset = window.resetAt ? Date.parse(window.resetAt) : Number.NaN;
      if (!Number.isFinite(reset) || reset <= now) continue;
      if (window.remaining === 0) blocked = Math.max(blocked ?? 0, reset);
      any = any === undefined ? reset : Math.min(any, reset);
    }
  }
  return blocked ?? any;
}

export interface AutoSettleCandidate {
  key: string;
  updatedAt: number;
  /** A run, a pending approval or question, or a watched pull request keeps the task active. */
  busy: boolean;
  pinned: boolean;
  /** The task's linked pull request: `open` (linked or watched and still open), `ended` (merged or closed) or none. */
  pullRequest?: "open" | "ended" | "none";
  /** A watched pull request still has work pending (an open watch): never settle. */
  watchPending?: boolean;
  /** When the user last wrote to the task; the idle clock counts only this when known, else `updatedAt`. */
  lastUserMessageAt?: number;
}

/**
 * The auto-settle view of one task: only the user's own message moves its idle clock; a watched pull
 * request that is still open holds it, and one that merged or closed settles it at once (row 3180).
 */
export function autoSettleCandidateForTask(input: {
  key: string;
  updatedAt: number;
  active: boolean;
  needsAttention: boolean;
  pinned: boolean;
  lastUserMessageAt?: number;
  /** The task's pull request watch, when it has one. */
  watch?: { status?: string } | null;
  /** Linked pull requests the host stored on the task; no state is known for them without a watch. */
  linkedPullRequestCount?: number;
}): AutoSettleCandidate {
  const ended = input.watch?.status === "merged" || input.watch?.status === "closed";
  return {
    key: input.key,
    updatedAt: input.updatedAt,
    busy: input.active || input.needsAttention,
    pinned: input.pinned,
    ...(input.lastUserMessageAt ? { lastUserMessageAt: input.lastUserMessageAt } : {}),
    pullRequest: ended ? "ended" : input.watch || (input.linkedPullRequestCount ?? 0) > 0 ? "open" : "none",
    watchPending: Boolean(input.watch) && !ended,
  };
}

/**
 * Keys to settle now: a merged or closed linked pull request settles the task at once; otherwise the task
 * must be idle for the configured days. Never busy, pinned, opted out, already resting, or watched with an
 * open pull request; with the keep-open-PR option a task with an open pull request is never idle-settled.
 */
export function selectAutoSettleKeys(
  candidates: readonly AutoSettleCandidate[],
  data: TaskRestData,
  now: number,
): string[] {
  if (!data.settings.autoSettleEnabled) return [];
  const threshold = now - data.settings.autoSettleIdleDays * DAY_MS;
  return candidates
    .filter((candidate) => {
      const entry = data.entries[candidate.key];
      if (entry?.autoSettleDisabled) return false;
      if (isTaskResting(entry, now)) return false;
      if (candidate.busy || candidate.pinned || candidate.watchPending) return false;
      if (candidate.pullRequest === "ended") return true;
      if (data.settings.autoSettleKeepOpenPr && candidate.pullRequest === "open") return false;
      const activeAt = candidate.lastUserMessageAt ?? candidate.updatedAt;
      return activeAt > 0 && activeAt <= threshold;
    })
    .map((candidate) => candidate.key);
}

export function readTaskRest(storage: BrowserStorageLike | null = getSafeLocalStorage()): TaskRestData {
  try {
    const raw = storage?.getItem(TASK_REST_STORAGE_KEY);
    return sanitizeTaskRest(raw ? JSON.parse(raw) : null);
  } catch {
    return sanitizeTaskRest(null);
  }
}

export function persistTaskRest(data: TaskRestData, storage: BrowserStorageLike | null = getSafeLocalStorage()): void {
  try {
    storage?.setItem(TASK_REST_STORAGE_KEY, JSON.stringify(sanitizeTaskRest(data)));
  } catch {
    // A preference write failure must not block sidebar interaction.
  }
}

interface TaskRestState extends TaskRestData {
  /** Replaces one task's entry (undefined removes it); returns the previous entry for Undo. */
  setEntry: (key: string, entry: TaskRestEntry | undefined) => TaskRestEntry | undefined;
  settle: (key: string, now?: number) => TaskRestEntry | undefined;
  snooze: (key: string, until: number, reason: "time" | "limit-reset", now?: number) => TaskRestEntry | undefined;
  /** Wake now and un-settle: the task is active again; the auto-settle opt-out is kept. */
  wake: (key: string) => TaskRestEntry | undefined;
  setAutoSettleDisabled: (key: string, disabled: boolean) => void;
  setSettings: (settings: Partial<TaskRestSettings>) => void;
  /** Removes expired snoozes. Returns the keys that woke. */
  expire: (now: number) => string[];
}

function commit(set: (partial: Partial<TaskRestState>) => void, get: () => TaskRestState, entries: Record<string, TaskRestEntry>, settings = get().settings) {
  set({ entries, settings });
  persistTaskRest({ entries, settings });
}

export const useTaskRestStore = create<TaskRestState>((set, get) => ({
  ...readTaskRest(),
  setEntry: (key, entry) => {
    const previous = get().entries[key];
    const entries = { ...get().entries };
    if (entry && Object.keys(entry).length > 0) entries[key] = entry;
    else delete entries[key];
    commit(set, get, entries);
    return previous;
  },
  settle: (key, now = Date.now()) => {
    const previous = get().entries[key];
    return get().setEntry(key, { ...(previous?.autoSettleDisabled ? { autoSettleDisabled: true } : {}), settledAt: now }) ?? previous;
  },
  snooze: (key, until, reason, now = Date.now()) => {
    const previous = get().entries[key];
    get().setEntry(key, { ...(previous?.autoSettleDisabled ? { autoSettleDisabled: true } : {}), snoozedAt: now, snoozedUntil: until, snoozeReason: reason });
    return previous;
  },
  wake: (key) => {
    const previous = get().entries[key];
    get().setEntry(key, previous?.autoSettleDisabled ? { autoSettleDisabled: true } : undefined);
    return previous;
  },
  setAutoSettleDisabled: (key, disabled) => {
    const previous = get().entries[key] ?? {};
    const next = { ...previous };
    if (disabled) next.autoSettleDisabled = true;
    else delete next.autoSettleDisabled;
    get().setEntry(key, next);
  },
  setSettings: (settings) => {
    const next = { ...get().settings, ...settings };
    next.autoSettleIdleDays = clampAutoSettleIdleDays(next.autoSettleIdleDays);
    commit(set, get, get().entries, next);
  },
  expire: (now) => {
    const woke: string[] = [];
    const entries: Record<string, TaskRestEntry> = {};
    for (const [key, entry] of Object.entries(get().entries)) {
      if (entry.settledAt === undefined && entry.snoozedUntil !== undefined && entry.snoozedUntil <= now) {
        woke.push(key);
        if (entry.autoSettleDisabled) entries[key] = { autoSettleDisabled: true };
      } else {
        entries[key] = entry;
      }
    }
    if (woke.length > 0) commit(set, get, entries);
    return woke;
  },
}));
