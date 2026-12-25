/**
 * Single-owner idle background `<webview>` freeze and memory-pressure discard scheduler.
 * Reclaims Chromium renderer Unified Memory (UMA) while never touching focused, audible,
 * recording, or active-agent tabs, and unfreezes immediately when focus returns.
 */
export const DEFAULT_IDLE_WEB_CONTENTS_FREEZE_MS = 5 * 60 * 1000;
export const DEFAULT_IDLE_WEB_CONTENTS_DISCARD_MS = 15 * 60 * 1000;
export const DEFAULT_IDLE_WEB_CONTENTS_SWEEP_MS = 30 * 1000;
export const DEFAULT_LOW_FREE_MEMORY_RATIO = 0.15;

export interface ReclaimableWebContents {
  readonly id: number;
  isDestroyed(): boolean;
  getType?(): string;
  isFocused?(): boolean;
  isCurrentlyAudible?(): boolean;
  isBeingCaptured?(): boolean;
  setBackgroundThrottling?(allowed: boolean): void;
  discard?(): void;
  loadURL?(url: string): Promise<void>;
  getURL?(): string;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export type IdleWebContentsReclaimAction = "unfreeze" | "freeze" | "discard" | "none";

export interface IdleWebContentsReclaimOptions {
  idleThresholdMs?: number;
  discardThresholdMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => { cancel(): void };
  isUnderMemoryPressure?: () => boolean;
  isActiveAgentGuest?: (webContentsId: number) => boolean;
  isRecordingGuest?: (webContentsId: number, contents: ReclaimableWebContents) => boolean;
  onFreeze?: (contents: ReclaimableWebContents) => void;
  onUnfreeze?: (contents: ReclaimableWebContents) => void;
  onDiscard?: (contents: ReclaimableWebContents) => void;
  onRestore?: (contents: ReclaimableWebContents, previousUrl: string | null) => void;
  logger?: { info?(message: string): void; warn(message: string): void };
}

export interface IdleWebContentsReclaimController {
  observe(contents: ReclaimableWebContents): void;
  markFocused(webContentsId: number): void;
  markBlurred(webContentsId: number): void;
  sweep(forceMemoryPressure?: boolean): { frozenIds: number[]; unfrozenIds: number[]; discardedIds: number[] };
  isFrozen(webContentsId: number): boolean;
  isDiscarded(webContentsId: number): boolean;
  status(): { observedCount: number; frozenCount: number; discardedCount: number };
  dispose(): void;
}

interface ObservedEntry {
  readonly contents: ReclaimableWebContents;
  focused: boolean;
  frozen: boolean;
  discarded: boolean;
  discardedUrl: string | null;
  lastActiveAt: number;
  cleanup: () => void;
}

export function isWebContentsProtectedFromReclaim(state: {
  focused: boolean; audible: boolean; recording: boolean; activeAgentTab: boolean;
}): boolean {
  return state.focused || state.audible || state.recording || state.activeAgentTab;
}

export function selectIdleWebContentsAction(input: {
  idleMs: number; freezeThresholdMs: number; discardThresholdMs: number;
  frozen: boolean; discarded: boolean; underMemoryPressure: boolean; protectedFromReclaim: boolean;
}): IdleWebContentsReclaimAction {
  if (input.protectedFromReclaim) return input.frozen || input.discarded ? "unfreeze" : "none";
  if (input.discarded) return "none";
  if (input.underMemoryPressure && input.idleMs >= input.discardThresholdMs) return "discard";
  if (!input.frozen && input.idleMs >= input.freezeThresholdMs) return "freeze";
  return "none";
}

export function isSystemMemoryUnderPressure(
  memoryInfo: { total: number; free: number } | undefined = process.getSystemMemoryInfo?.(),
  thresholdRatio: number = DEFAULT_LOW_FREE_MEMORY_RATIO,
): boolean {
  if (!memoryInfo || memoryInfo.total <= 0) return false;
  return memoryInfo.free / memoryInfo.total <= thresholdRatio;
}

const safeBool = (read: () => boolean | undefined): boolean => {
  try { return read() === true; } catch { return false; }
};

export function createIdleWebContentsReclaimController(
  options: IdleWebContentsReclaimOptions = {},
): IdleWebContentsReclaimController {
  const now = options.now ?? Date.now;
  const freezeThresholdMs = Math.max(0, options.idleThresholdMs ?? DEFAULT_IDLE_WEB_CONTENTS_FREEZE_MS);
  const discardThresholdMs = Math.max(freezeThresholdMs, options.discardThresholdMs ?? DEFAULT_IDLE_WEB_CONTENTS_DISCARD_MS);
  const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_IDLE_WEB_CONTENTS_SWEEP_MS;
  const schedule = options.schedule ?? ((callback: () => void, delayMs: number) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  });

  const entries = new Map<number, ObservedEntry>();
  let sweepTimer: { cancel(): void } | null = null;
  let disposed = false;

  const stopTimer = () => { sweepTimer?.cancel(); sweepTimer = null; };
  const ensureTimer = () => {
    if (disposed || sweepTimer || entries.size === 0 || sweepIntervalMs <= 0) return;
    sweepTimer = schedule(() => { sweepTimer = null; if (!disposed) { sweep(); ensureTimer(); } }, sweepIntervalMs);
  };
  const removeEntry = (id: number) => {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    entry.cleanup();
    if (entries.size === 0) stopTimer();
  };

  const unfreezeEntry = (entry: ObservedEntry): boolean => {
    if (!entry.frozen && !entry.discarded) return false;
    const wasDiscarded = entry.discarded;
    const previousUrl = entry.discardedUrl;
    entry.frozen = false;
    entry.discarded = false;
    entry.discardedUrl = null;
    if (!entry.contents.isDestroyed()) {
      try { entry.contents.setBackgroundThrottling?.(false); } catch { /* Ignore teardown races. */ }
      options.onUnfreeze?.(entry.contents);
      if (wasDiscarded) {
        if (options.onRestore) options.onRestore(entry.contents, previousUrl);
        else if (previousUrl && previousUrl !== "about:blank") void entry.contents.loadURL?.(previousUrl)?.catch(() => undefined);
      }
    }
    return true;
  };

  const freezeEntry = (entry: ObservedEntry): boolean => {
    if (entry.frozen || entry.contents.isDestroyed()) return false;
    entry.frozen = true;
    try { entry.contents.setBackgroundThrottling?.(true); } catch { /* Ignore teardown races. */ }
    options.onFreeze?.(entry.contents);
    return true;
  };

  const discardEntry = (entry: ObservedEntry): boolean => {
    if (entry.discarded || entry.contents.isDestroyed()) return false;
    let currentUrl: string | null = null;
    try { const url = entry.contents.getURL?.(); if (url && url !== "about:blank") currentUrl = url; } catch { /* ignore */ }
    entry.frozen = true;
    entry.discarded = true;
    entry.discardedUrl = currentUrl;
    if (options.onDiscard) options.onDiscard(entry.contents);
    else if (entry.contents.discard) entry.contents.discard();
    else {
      try { entry.contents.setBackgroundThrottling?.(true); void entry.contents.loadURL?.("about:blank")?.catch(() => undefined); }
      catch { /* Ignore teardown races. */ }
    }
    return true;
  };

  const isProtected = (entry: ObservedEntry): boolean => isWebContentsProtectedFromReclaim({
    focused: entry.focused || safeBool(() => entry.contents.isFocused?.()),
    audible: safeBool(() => entry.contents.isCurrentlyAudible?.()),
    recording: safeBool(() => entry.contents.isBeingCaptured?.()) || (options.isRecordingGuest?.(entry.contents.id, entry.contents) ?? false),
    activeAgentTab: options.isActiveAgentGuest?.(entry.contents.id) ?? false,
  });

  const markFocused = (webContentsId: number): void => {
    const entry = entries.get(webContentsId);
    if (!entry) return;
    entry.focused = true;
    entry.lastActiveAt = now();
    unfreezeEntry(entry);
  };
  const markBlurred = (webContentsId: number): void => {
    const entry = entries.get(webContentsId);
    if (!entry) return;
    entry.focused = false;
    entry.lastActiveAt = now();
  };

  const sweep = (forceMemoryPressure?: boolean) => {
    const frozenIds: number[] = [];
    const unfrozenIds: number[] = [];
    const discardedIds: number[] = [];
    if (disposed) return { frozenIds, unfrozenIds, discardedIds };
    const currentNow = now();
    const underMemoryPressure = forceMemoryPressure ?? (options.isUnderMemoryPressure ? options.isUnderMemoryPressure() : isSystemMemoryUnderPressure());
    for (const [id, entry] of [...entries.entries()]) {
      if (entry.contents.isDestroyed()) { removeEntry(id); continue; }
      const protectedFromReclaim = isProtected(entry);
      if (protectedFromReclaim) entry.lastActiveAt = currentNow;
      const action = selectIdleWebContentsAction({
        idleMs: Math.max(0, currentNow - entry.lastActiveAt),
        freezeThresholdMs, discardThresholdMs, frozen: entry.frozen, discarded: entry.discarded, underMemoryPressure, protectedFromReclaim,
      });
      if (action === "unfreeze" && unfreezeEntry(entry)) unfrozenIds.push(id);
      else if (action === "discard" && discardEntry(entry)) discardedIds.push(id);
      else if (action === "freeze" && freezeEntry(entry)) frozenIds.push(id);
    }
    return { frozenIds, unfrozenIds, discardedIds };
  };

  return {
    observe(contents) {
      if (disposed || contents.isDestroyed() || entries.has(contents.id)) return;
      if (contents.getType && contents.getType() !== "webview") return;
      const id = contents.id;
      const onFocus = () => markFocused(id);
      const onBlur = () => markBlurred(id);
      const onAudio = () => { const e = entries.get(id); if (e) { e.lastActiveAt = now(); if (safeBool(() => contents.isCurrentlyAudible?.())) unfreezeEntry(e); } };
      const onLoad = () => { const e = entries.get(id); if (e && !e.discarded) e.lastActiveAt = now(); };
      const onDestroyed = () => removeEntry(id);
      contents.on?.("focus", onFocus);
      contents.on?.("blur", onBlur);
      contents.on?.("media-started-playing", onAudio);
      contents.on?.("audio-state-changed", onAudio);
      contents.on?.("did-finish-load", onLoad);
      contents.on?.("destroyed", onDestroyed);
      entries.set(id, {
        contents, focused: safeBool(() => contents.isFocused?.()), frozen: false, discarded: false, discardedUrl: null, lastActiveAt: now(),
        cleanup: () => {
          contents.removeListener?.("focus", onFocus);
          contents.removeListener?.("blur", onBlur);
          contents.removeListener?.("media-started-playing", onAudio);
          contents.removeListener?.("audio-state-changed", onAudio);
          contents.removeListener?.("did-finish-load", onLoad);
          contents.removeListener?.("destroyed", onDestroyed);
        },
      });
      ensureTimer();
    },
    markFocused,
    markBlurred,
    sweep,
    isFrozen: (id) => entries.get(id)?.frozen === true,
    isDiscarded: (id) => entries.get(id)?.discarded === true,
    status() {
      let frozenCount = 0; let discardedCount = 0;
      for (const e of entries.values()) { if (e.frozen) frozenCount += 1; if (e.discarded) discardedCount += 1; }
      return { observedCount: entries.size, frozenCount, discardedCount };
    },
    dispose() { disposed = true; stopTimer(); for (const e of entries.values()) e.cleanup(); entries.clear(); },
  };
}
