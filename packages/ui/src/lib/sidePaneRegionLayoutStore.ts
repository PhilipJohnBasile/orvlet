// Stored side pane region layout (specs/side-pane-layout.md): which tab kinds open in the lower
// region, the split ratio and whether the Browser / Background tasks suggestion was offered.
// Renderer-local preference; every window keeps its live copy, main windows write it back.
import { create } from "zustand";
import { MAIN_WINDOW_KEY_QUERY_KEY, parseMainWindowKey } from "@orvlet/shared/desktop-main-windows";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import {
  isSidePaneTabKind,
  type SidePaneRegion,
  type SidePaneTabKind,
} from "@/lib/sidePaneRegions.js";

export const SIDE_PANE_REGION_LAYOUT_STORAGE_KEY = "orvlet-side-pane-regions:v1";
export const SIDE_PANE_LOWER_RATIO_DEFAULT = 0.5;
export const SIDE_PANE_LOWER_RATIO_MIN = 0.2;
export const SIDE_PANE_LOWER_RATIO_MAX = 0.8;
const MAX_STORED_KINDS = 32;

/** Which side of the conversation the side pane is docked to (specs/side-pane-layout.md). */
export type SidePaneDock = "right" | "left";
export type SidePaneSplitDirection = "horizontal" | "vertical";

export interface SidePaneRegionLayout {
  dock: SidePaneDock;
  direction: SidePaneSplitDirection;
  lowerKinds: SidePaneTabKind[];
  /** Share of the split dimension (height for rows, width for columns) given to the second region. */
  lowerRatio: number;
  suggestionOffered: boolean;
}

export const DEFAULT_SIDE_PANE_REGION_LAYOUT: SidePaneRegionLayout = {
  dock: "right",
  direction: "vertical",
  lowerKinds: [],
  lowerRatio: SIDE_PANE_LOWER_RATIO_DEFAULT,
  suggestionOffered: false,
};

export function clampSidePaneLowerRatio(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return SIDE_PANE_LOWER_RATIO_DEFAULT;
  return Math.min(SIDE_PANE_LOWER_RATIO_MAX, Math.max(SIDE_PANE_LOWER_RATIO_MIN, value));
}

/** Validates a stored value; anything unusable falls back to the single-region default. */
export function sanitizeSidePaneRegionLayout(raw: unknown): SidePaneRegionLayout {
  if (typeof raw !== "object" || raw === null || (raw as { version?: unknown }).version !== 1) {
    return DEFAULT_SIDE_PANE_REGION_LAYOUT;
  }
  const record = raw as Record<string, unknown>;
  const kinds = Array.isArray(record.lowerKinds)
    ? [...new Set(record.lowerKinds.filter(isSidePaneTabKind))].slice(0, MAX_STORED_KINDS)
    : [];
  return {
    // Absent in layouts written before docking existed: the side pane stays on the right.
    dock: record.dock === "left" ? "left" : "right",
    direction: record.direction === "horizontal" ? "horizontal" : "vertical",
    lowerKinds: kinds,
    lowerRatio: clampSidePaneLowerRatio(record.lowerRatio),
    suggestionOffered: record.suggestionOffered === true,
  };
}

type LayoutStorage = Pick<Storage, "getItem" | "setItem"> &
  Partial<Pick<Storage, "key" | "length" | "removeItem">>;

function defaultStorage(): LayoutStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readStoredSidePaneRegionLayout(
  storage: LayoutStorage | null = defaultStorage(),
): SidePaneRegionLayout {
  try {
    const raw = storage?.getItem(SIDE_PANE_REGION_LAYOUT_STORAGE_KEY);
    return raw ? sanitizeSidePaneRegionLayout(JSON.parse(raw)) : DEFAULT_SIDE_PANE_REGION_LAYOUT;
  } catch {
    // Corrupt JSON or blocked storage: the default layout still works for this window.
    return DEFAULT_SIDE_PANE_REGION_LAYOUT;
  }
}

let lastWritten: string | null = null;

export function writeStoredSidePaneRegionLayout(
  layout: SidePaneRegionLayout,
  storage: LayoutStorage | null = defaultStorage(),
): void {
  const serialized = JSON.stringify({
    version: 1,
    dock: layout.dock,
    direction: layout.direction,
    lowerKinds: layout.lowerKinds,
    lowerRatio: Math.round(layout.lowerRatio * 1000) / 1000,
    suggestionOffered: layout.suggestionOffered,
  });
  if (serialized === lastWritten) return;
  try {
    storage?.setItem(SIDE_PANE_REGION_LAYOUT_STORAGE_KEY, serialized);
    lastWritten = serialized;
  } catch {
    // No writable storage (private window, quota): the live layout keeps working.
  }
}

// ── Per-window layouts (task windows and New Windows) ──

export const SIDE_PANE_WINDOW_LAYOUTS_STORAGE_KEY = "orvlet-side-pane-window-layouts:v1";
export const SIDE_PANE_WINDOW_LAYOUT_STORAGE_PREFIX = "orvlet-side-pane-window-layout:v2:";
export const MAX_SIDE_PANE_WINDOW_LAYOUTS = 64;

/**
 * The stored-layout identity of this window: a task window is restored with the same workspace and
 * task after a relaunch, so that pair keys its layout; a New Window is restored with its window key.
 * The first main window uses the main layout (null).
 */
export function sidePaneLayoutWindowKey(role: string, search: string): string | null {
  if (role !== "task") {
    try {
      const key = parseMainWindowKey(new URLSearchParams(search).get(MAIN_WINDOW_KEY_QUERY_KEY));
      return key ? `main:${key}` : null;
    } catch {
      return null;
    }
  }
  try {
    const params = new URLSearchParams(search);
    const workspace = params.get("initialWorkspacePath")?.trim();
    const taskId = params.get("initialTaskId")?.trim();
    return workspace && taskId ? `task:${workspace}\n${taskId}` : null;
  } catch {
    return null;
  }
}

interface StoredWindowLayouts {
  version: 1;
  entries: Record<string, { layout: unknown; usedAt: number }>;
}

function readWindowLayouts(storage: LayoutStorage | null): StoredWindowLayouts {
  try {
    const raw = storage?.getItem(SIDE_PANE_WINDOW_LAYOUTS_STORAGE_KEY);
    if (!raw) return { version: 1, entries: {} };
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return { version: 1, entries: {} };
    const record = parsed as { version?: unknown; entries?: unknown };
    if (record.version !== 1 || typeof record.entries !== "object" || record.entries === null) {
      return { version: 1, entries: {} };
    }
    const entries: StoredWindowLayouts["entries"] = {};
    for (const [key, value] of Object.entries(record.entries as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const usedAt = (value as { usedAt?: unknown }).usedAt;
      entries[key] = {
        layout: (value as { layout?: unknown }).layout,
        usedAt: typeof usedAt === "number" && Number.isFinite(usedAt) ? usedAt : 0,
      };
    }
    return { version: 1, entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

interface StoredWindowLayout {
  version: 2;
  layout: unknown;
  usedAt: number;
}

function windowLayoutStoragePrefix(windowKey: string): string {
  return `${SIDE_PANE_WINDOW_LAYOUT_STORAGE_PREFIX}${encodeURIComponent(windowKey)}:`;
}

function parseWindowLayout(raw: string | null): StoredWindowLayout | null {
  try {
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as { version?: unknown; layout?: unknown; usedAt?: unknown };
    if (record.version !== 2 || typeof record.layout !== "object" || record.layout === null)
      return null;
    if ((record.layout as { version?: unknown }).version !== 1) return null;
    return {
      version: 2,
      layout: record.layout,
      usedAt:
        typeof record.usedAt === "number" && Number.isFinite(record.usedAt) ? record.usedAt : 0,
    };
  } catch {
    return null;
  }
}

function readIndependentWindowLayout(
  windowKey: string,
  storage: LayoutStorage | null,
): StoredWindowLayout | null {
  try {
    if (!storage?.key || typeof storage.length !== "number") return null;
    const prefix = windowLayoutStoragePrefix(windowKey);
    let newest: StoredWindowLayout | null = null;
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key?.startsWith(prefix) || !parseMainWindowKey(key.slice(prefix.length))) continue;
      const record = parseWindowLayout(storage.getItem(key));
      if (record && (!newest || record.usedAt > newest.usedAt)) newest = record;
    }
    return newest;
  } catch {
    return null;
  }
}

/** This window's own stored layout, or null when it has none (the caller falls back to main). */
export function readWindowSidePaneRegionLayout(
  windowKey: string,
  storage: LayoutStorage | null = defaultStorage(),
): SidePaneRegionLayout | null {
  const independent = readIndependentWindowLayout(windowKey, storage);
  if (independent) return sanitizeSidePaneRegionLayout(independent.layout);
  const entry = readWindowLayouts(storage).entries[windowKey];
  return entry ? sanitizeSidePaneRegionLayout(entry.layout) : null;
}

function pruneIndependentWindowLayouts(storage: LayoutStorage, currentKey: string): void {
  if (!storage.key || !storage.removeItem || typeof storage.length !== "number") return;
  const records: { key: string; windowKey: string; usedAt: number }[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith(SIDE_PANE_WINDOW_LAYOUT_STORAGE_PREFIX)) continue;
    const separator = key.lastIndexOf(":");
    if (
      separator < SIDE_PANE_WINDOW_LAYOUT_STORAGE_PREFIX.length ||
      !parseMainWindowKey(key.slice(separator + 1))
    )
      continue;
    const record = parseWindowLayout(storage.getItem(key));
    if (record) records.push({ key, windowKey: key.slice(0, separator), usedAt: record.usedAt });
  }
  const newest = new Map<string, (typeof records)[number]>();
  const obsolete: string[] = [];
  for (const record of records) {
    const previous = newest.get(record.windowKey);
    if (
      !previous ||
      record.key === currentKey ||
      (previous.key !== currentKey && record.usedAt > previous.usedAt)
    ) {
      if (previous) obsolete.push(previous.key);
      newest.set(record.windowKey, record);
    } else {
      obsolete.push(record.key);
    }
  }
  const expired = [...newest.values()]
    .filter((record) => record.key !== currentKey)
    .sort((left, right) => left.usedAt - right.usedAt || left.key.localeCompare(right.key))
    .slice(0, Math.max(0, newest.size - MAX_SIDE_PANE_WINDOW_LAYOUTS))
    .map((record) => record.key);
  // Revisions are immutable: a newer save always has a different key from this snapshot.
  for (const key of [...obsolete, ...expired]) storage.removeItem(key);
}

/** Writes only this window's record, so overlapping renderer writes cannot erase another entry. */
export function writeWindowSidePaneRegionLayout(
  windowKey: string,
  layout: SidePaneRegionLayout,
  storage: LayoutStorage | null = defaultStorage(),
  now: number = Date.now(),
): void {
  try {
    if (!storage) return;
    const saved = readIndependentWindowLayout(windowKey, storage);
    const recordLayout = serializableLayout(layout);
    if (saved && JSON.stringify(saved.layout) === JSON.stringify(recordLayout)) return;
    const key = `${windowLayoutStoragePrefix(windowKey)}${crypto.randomUUID()}`;
    const usedAt = Math.max(
      Number.isFinite(now) ? now : Date.now(),
      (saved?.usedAt ?? -Infinity) + 1,
    );
    storage.setItem(key, JSON.stringify({ version: 2, layout: recordLayout, usedAt }));
    pruneIndependentWindowLayouts(storage, key);
  } catch {
    // No writable storage: the live layout keeps working for this window.
  }
}

function serializableLayout(layout: SidePaneRegionLayout) {
  return {
    version: 1,
    dock: layout.dock,
    direction: layout.direction,
    lowerKinds: layout.lowerKinds,
    lowerRatio: Math.round(layout.lowerRatio * 1000) / 1000,
    suggestionOffered: layout.suggestionOffered,
  };
}

/** This window's stored-layout identity (null for the first main window), read from its page URL. */
export function currentSidePaneLayoutWindowKey(): string | null {
  try {
    const search = typeof globalThis.location === "undefined" ? "" : globalThis.location.search;
    return sidePaneLayoutWindowKey(isTaskWindow() ? "task" : "main", search);
  } catch {
    return null;
  }
}
const currentWindowKey = currentSidePaneLayoutWindowKey;

/** The layout this window starts with: its own entry (task and New Windows), else the main layout. */
export function readInitialSidePaneRegionLayout(
  windowKey: string | null,
  storage: LayoutStorage | null = defaultStorage(),
): SidePaneRegionLayout {
  return (
    (windowKey ? readWindowSidePaneRegionLayout(windowKey, storage) : null) ??
    readStoredSidePaneRegionLayout(storage)
  );
}

export interface SidePaneRegionLayoutStore extends SidePaneRegionLayout {
  setDock: (dock: SidePaneDock) => void;
  setDirection: (direction: SidePaneSplitDirection) => void;
  setKindRegion: (kind: SidePaneTabKind, region: SidePaneRegion) => void;
  setLowerRatio: (ratio: number) => void;
  markSuggestionOffered: () => void;
  /** Replaces the frame in one update (layout presets); the suggestion flag is kept. */
  applyFrame: (frame: Pick<SidePaneRegionLayout, "dock" | "direction" | "lowerKinds" | "lowerRatio">) => void;
}

export function applyKindRegion(
  kinds: readonly SidePaneTabKind[],
  kind: SidePaneTabKind,
  region: SidePaneRegion,
): SidePaneTabKind[] {
  const without = kinds.filter((candidate) => candidate !== kind);
  return region === "lower" ? [...without, kind].slice(-MAX_STORED_KINDS) : without;
}

const windowKey = currentWindowKey();

export const useSidePaneRegionLayoutStore = create<SidePaneRegionLayoutStore>()((set) => ({
  ...readInitialSidePaneRegionLayout(windowKey),
  setDock: (dock) => set((state) => (state.dock === dock ? state : { dock })),
  setDirection: (direction) =>
    set((state) => (state.direction === direction ? state : { direction })),
  setKindRegion: (kind, region) =>
    set((state) => {
      const lowerKinds = applyKindRegion(state.lowerKinds, kind, region);
      return lowerKinds.length === state.lowerKinds.length &&
        lowerKinds.every((value, index) => value === state.lowerKinds[index])
        ? state
        : { lowerKinds };
    }),
  setLowerRatio: (ratio) =>
    set((state) => {
      const lowerRatio = clampSidePaneLowerRatio(ratio);
      return lowerRatio === state.lowerRatio ? state : { lowerRatio };
    }),
  markSuggestionOffered: () =>
    set((state) => (state.suggestionOffered ? state : { suggestionOffered: true })),
  applyFrame: (frame) =>
    set({
      dock: frame.dock,
      direction: frame.direction,
      lowerKinds: [...frame.lowerKinds].slice(-MAX_STORED_KINDS),
      lowerRatio: clampSidePaneLowerRatio(frame.lowerRatio),
    }),
}));

// A task window or a New Window shares storage with the other windows: it writes only its own entry,
// never the main layout (specs/side-pane-layout.md, "Per-window layouts").
useSidePaneRegionLayoutStore.subscribe((state) => {
  if (windowKey) {
    writeWindowSidePaneRegionLayout(windowKey, state);
    return;
  }
  if (isTaskWindow()) return;
  writeStoredSidePaneRegionLayout(state);
});
