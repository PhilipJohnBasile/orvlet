// New Windows restored after relaunch (specs/desktop-windows.md, "Restore New Windows"). Main keeps
// the key and placement of every open New Window in the application settings; the settings service
// stays the persistence owner. An approved quit keeps the entries so the next launch restores them.
// Multi-window records remain keyed by windowKey and update in place across native macOS tab
// merges, detachments, and independent tab closes (MAC-15).
import type { Rectangle } from "electron";
import {
  MAX_RESTORED_MAIN_WINDOWS,
  recoverMainWindowDescriptors,
  type MainWindowDescriptor,
} from "@orvlet/shared";
import {
  resolveDesktopWindowPlacement,
  separateIdenticalWindowPlacements,
  type DesktopWindowPlacement,
} from "./desktopWindowPlacement.js";

const MOVE_PERSIST_DEBOUNCE_MS = 500;
const MIN_DESCRIPTOR_COORD = -100_000;
const MAX_DESCRIPTOR_COORD = 100_000;
const MIN_DESCRIPTOR_SIZE = 320;
const MAX_DESCRIPTOR_SIZE = 20_000;

export interface TrackedMainWindow {
  isDestroyed(): boolean;
  getNormalBounds(): Rectangle;
  isMaximized(): boolean;
  on(
    event: "move" | "resize" | "moved" | "resized" | "maximize" | "unmaximize" | "closed",
    listener: () => void,
  ): unknown;
}

export interface MainWindowTracker {
  /** Starts keeping this New Window's entry; it is written at once. */
  track(win: TrackedMainWindow, windowKey: string): void;
  /** Captures current normal bounds of all live tracked windows and writes once if anything changed. */
  syncAll(): Promise<void>;
  /** The entries as last written or queued. */
  descriptors(): MainWindowDescriptor[];
  /** Commits pending debounced moves/resizes (while not quitting) and resolves when every queued write has finished. */
  flush(): Promise<void>;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.round(value), min), max);
}

function isSameDescriptor(a: MainWindowDescriptor | undefined, b: MainWindowDescriptor): boolean {
  return (
    a !== undefined &&
    a.windowKey === b.windowKey &&
    a.maximized === b.maximized &&
    a.bounds.x === b.bounds.x &&
    a.bounds.y === b.bounds.y &&
    a.bounds.width === b.bounds.width &&
    a.bounds.height === b.bounds.height
  );
}

function isUsableBounds(bounds: Rectangle | null | undefined): bounds is Rectangle {
  return Boolean(
    bounds &&
      Number.isFinite(bounds.x) &&
      Number.isFinite(bounds.y) &&
      Number.isFinite(bounds.width) &&
      Number.isFinite(bounds.height) &&
      bounds.width > 0 &&
      bounds.height > 0,
  );
}

export function createMainWindowTracker(options: {
  initial: readonly MainWindowDescriptor[];
  persist: (descriptors: MainWindowDescriptor[]) => Promise<void>;
  /** True once the user approved quitting: closing windows then keeps their entries. */
  isQuitting: () => boolean;
  onError?: (error: unknown) => void;
  debounceMs?: number;
}): MainWindowTracker {
  let entries = recoverMainWindowDescriptors(options.initial);
  let writes: Promise<void> = Promise.resolve();
  const debounceMs = options.debounceMs ?? MOVE_PERSIST_DEBOUNCE_MS;
  const trackedByKey = new Map<
    string,
    {
      win: TrackedMainWindow;
      hasPendingTimer: () => boolean;
      cancelTimer: () => void;
      capture: () => boolean;
    }
  >();

  const write = () => {
    const snapshot = entries.map((entry) => ({ ...entry, bounds: { ...entry.bounds } }));
    writes = writes
      .then(() => options.persist(snapshot))
      .catch((error: unknown) => options.onError?.(error));
    return writes;
  };

  const describe = (win: TrackedMainWindow, windowKey: string): MainWindowDescriptor | null => {
    const rawBounds = win.getNormalBounds();
    const existing = entries.find((entry) => entry.windowKey === windowKey);
    // Inactive or transitioning macOS native tabs can transiently report zero/non-finite bounds;
    // keep the last valid bounds instead of corrupting the stored restoration record.
    if (!isUsableBounds(rawBounds)) {
      if (existing) {
        return {
          windowKey,
          bounds: { ...existing.bounds },
          maximized: win.isMaximized(),
        };
      }
      return null;
    }
    return {
      windowKey,
      bounds: {
        x: clampInt(rawBounds.x, MIN_DESCRIPTOR_COORD, MAX_DESCRIPTOR_COORD),
        y: clampInt(rawBounds.y, MIN_DESCRIPTOR_COORD, MAX_DESCRIPTOR_COORD),
        width: clampInt(rawBounds.width, MIN_DESCRIPTOR_SIZE, MAX_DESCRIPTOR_SIZE),
        height: clampInt(rawBounds.height, MIN_DESCRIPTOR_SIZE, MAX_DESCRIPTOR_SIZE),
      },
      maximized: win.isMaximized(),
    };
  };

  const upsert = (descriptor: MainWindowDescriptor): boolean => {
    const existingIndex = entries.findIndex((entry) => entry.windowKey === descriptor.windowKey);
    if (existingIndex !== -1) {
      if (isSameDescriptor(entries[existingIndex], descriptor)) {
        return false;
      }
      // Update in place to preserve window/tab restoration order across tab switches, merges and detaches.
      entries = entries.map((entry, index) => (index === existingIndex ? descriptor : entry));
      return true;
    }
    entries = [...entries, descriptor].slice(-MAX_RESTORED_MAIN_WINDOWS);
    return true;
  };

  return {
    track(win, windowKey) {
      trackedByKey.get(windowKey)?.cancelTimer();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cancelTimer = () => {
        if (timer) clearTimeout(timer);
        timer = null;
      };
      const isCurrentWindow = () => trackedByKey.get(windowKey)?.win === win;
      const capture = (): boolean => {
        if (!isCurrentWindow() || win.isDestroyed() || options.isQuitting()) return false;
        const next = describe(win, windowKey);
        if (!next) return false;
        return upsert(next);
      };
      const commit = (forceWrite = false) => {
        cancelTimer();
        if (!isCurrentWindow() || win.isDestroyed() || options.isQuitting()) return;
        const changed = capture();
        if (changed || forceWrite) {
          void write();
        }
      };
      const schedule = () => {
        if (!isCurrentWindow() || win.isDestroyed() || options.isQuitting()) return;
        cancelTimer();
        timer = setTimeout(() => commit(false), debounceMs);
      };
      trackedByKey.set(windowKey, {
        win,
        hasPendingTimer: () => timer !== null,
        cancelTimer,
        capture,
      });
      commit(true);
      win.on("move", schedule);
      win.on("resize", schedule);
      // macOS emits moved/resized once a drag, native tab merge, or tab detach finishes.
      win.on("moved", () => commit(false));
      win.on("resized", () => commit(false));
      win.on("maximize", () => commit(false));
      win.on("unmaximize", () => commit(false));
      win.on("closed", () => {
        cancelTimer();
        if (!isCurrentWindow()) return;
        trackedByKey.delete(windowKey);
        // A window closed because the app quits stays in the list and comes back next launch.
        if (options.isQuitting()) return;
        const next = entries.filter((entry) => entry.windowKey !== windowKey);
        if (next.length !== entries.length) {
          entries = next;
          void write();
        }
      });
    },
    syncAll: async () => {
      if (options.isQuitting()) {
        await writes;
        return;
      }
      let changed = false;
      for (const record of trackedByKey.values()) {
        record.cancelTimer();
        if (record.capture()) changed = true;
      }
      if (changed) void write();
      await writes;
    },
    descriptors: () => entries.map((entry) => ({ ...entry, bounds: { ...entry.bounds } })),
    flush: async () => {
      if (!options.isQuitting()) {
        let changed = false;
        for (const record of trackedByKey.values()) {
          if (!record.hasPendingTimer()) continue;
          record.cancelTimer();
          if (record.capture()) changed = true;
        }
        if (changed) void write();
      }
      await writes;
    },
  };
}

/** Where each stored New Window opens: its saved placement, clamped to a connected display. */
export function resolveRestoredMainWindowPlacements(
  descriptors: readonly MainWindowDescriptor[],
  workAreas: readonly Rectangle[],
  primaryWorkArea: Rectangle,
  options?: {
    /** Separate identical non-maximized bounds (e.g., previously merged tabs restored with native tabbing off). */
    separateIdenticalBounds?: boolean;
  },
): Array<{ windowKey: string; placement: DesktopWindowPlacement }> {
  const resolved = recoverMainWindowDescriptors(descriptors).map((descriptor) => ({
    windowKey: descriptor.windowKey,
    placement: resolveDesktopWindowPlacement(
      { ...descriptor.bounds, maximized: descriptor.maximized },
      workAreas,
      primaryWorkArea,
    ),
  }));
  if (options?.separateIdenticalBounds) {
    return separateIdenticalWindowPlacements(resolved, workAreas, primaryWorkArea);
  }
  return resolved;
}
