/**
 * Main-owned local app lock for specs/desktop-app-lock-v153-row-1025.md.
 * This controller intentionally has no confirmation fallback: only a successful operating-system
 * owner authentication (Touch ID or the Mac login password) can release a lock. The Electron edges
 * and the authenticator are supplied by Main so the state transitions are testable.
 */
export interface DesktopAppLockWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  getOpacity(): number;
  setOpacity(opacity: number): void;
  hide(): void;
  show(): void;
}

export interface DesktopAppLockSettingsPatch {
  appLockEnabled?: boolean;
  appLockIdleMinutes?: number;
}

/**
 * The lock values Main uses when the startup settings cannot be read at all: only the
 * administrator's managed policy, which is read separately from setting.json. Anything else in the
 * policy is ignored, and a policy without app-lock values yields an unlocked start.
 */
export function appLockSettingsFromManagedPolicy(managed: unknown): DesktopAppLockSettingsPatch {
  if (!managed || typeof managed !== "object" || Array.isArray(managed)) return {};
  const { appLockEnabled, appLockIdleMinutes } = managed as Record<string, unknown>;
  return {
    ...(typeof appLockEnabled === "boolean" ? { appLockEnabled } : {}),
    ...(typeof appLockIdleMinutes === "number" && Number.isFinite(appLockIdleMinutes) ? { appLockIdleMinutes } : {}),
  };
}

export interface DesktopAppLockDependencies {
  platform: NodeJS.Platform;
  windows(): readonly DesktopAppLockWindow[];
  onWindowCreated(handler: (window: DesktopAppLockWindow) => void): () => void;
  onWindowShow(window: DesktopAppLockWindow, handler: () => void): () => void;
  onWindowClosed(window: DesktopAppLockWindow, handler: () => void): () => void;
  onActivate(handler: () => void): () => void;
  onScreenLocked(handler: () => void): () => void;
  onScreenUnlocked(handler: () => void): () => void;
  /** Whether owner authentication (Touch ID or the Mac password) can be asked for now. */
  canAuthenticate(): boolean | Promise<boolean>;
  /** Resolves only after the owner authenticated; rejects on cancel, failure or unavailability. */
  authenticate(reason: string): Promise<void>;
  /** Stops an authentication prompt that no longer matters (macOS screen lock, dispose). */
  cancelAuthentication?(): void;
  /**
   * False when Main must never show a native confirmation (background acceptance mode,
   * specs/standalone-desktop.md). The lock then stays engaged and is never released.
   */
  mayPromptTouchID?(): boolean;
  systemIdleSeconds(): number;
  setInterval(handler: () => void, intervalMs: number): unknown;
  clearInterval(timer: unknown): void;
  now(): number;
  logger: {
    info(message: string): void;
    warn(message: string): void;
  };
}

export interface DesktopAppLockStatus {
  enabled: boolean;
  locked: boolean;
  idleMinutes: number;
  authenticating: boolean;
}

interface WindowRecord {
  originalOpacity: number;
  showAfterUnlock: boolean;
  removeShowListener: () => void;
  removeClosedListener: () => void;
}

const DEFAULT_IDLE_MINUTES = 5;
const MIN_IDLE_MINUTES = 1;
const MAX_IDLE_MINUTES = 60;
const CHECK_IDLE_INTERVAL_MS = 1_000;
const RETRY_AFTER_CANCEL_MS = 3_000;
const AUTHENTICATION_REASON = "unlock Orvlet";

function idleMinutesOrDefault(value: number | undefined): number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_IDLE_MINUTES && value <= MAX_IDLE_MINUTES
    ? value
    : DEFAULT_IDLE_MINUTES;
}

/**
 * Creates the Main-owned app lock. When enabled, construction starts locked so Main can create the
 * first BrowserWindow without exposing its contents before the startup authentication completes.
 */
export function createDesktopAppLockV153Row1025(
  dependencies: DesktopAppLockDependencies,
  initialSettings: DesktopAppLockSettingsPatch = {},
): {
  status(): DesktopAppLockStatus;
  /** The single lock state every locked surface reads (notifications, menus, the BLE buddy). */
  isLocked(): boolean;
  /** Called when the lock state changes; returns the remover. */
  onLockStateChange(listener: (locked: boolean) => void): () => void;
  applySettings(patch: DesktopAppLockSettingsPatch): void;
  lockForScreenLock(): void;
  unlockFromScreenLock(): void;
  onActivate(): void;
  /** A user action on a locked surface (a notification click, Open Orvlet) asks for Touch ID. */
  requestUnlock(): void;
  dispose(): void;
} {
  const supportedPlatform = dependencies.platform === "darwin";
  let enabled = supportedPlatform && initialSettings.appLockEnabled === true;
  let idleMinutes = idleMinutesOrDefault(initialSettings.appLockIdleMinutes);
  let locked = enabled;
  let authenticating = false;
  let retryAfter = 0;
  let lastUnlockAt = 0;
  let operatingSystemLocked = false;
  let authenticationGeneration = 0;
  let retryAfterAuthentication = false;
  let idleTimer: unknown;
  let disposed = false;
  let promptRefusalLogged = false;
  const records = new Map<DesktopAppLockWindow, WindowRecord>();
  const lockListeners = new Set<(locked: boolean) => void>();

  const notifyLockState = () => {
    for (const listener of lockListeners) {
      try {
        listener(locked);
      } catch {
        dependencies.logger.warn("[app-lock] a lock state listener failed");
      }
    }
  };

  const conceal = (window: DesktopAppLockWindow) => {
    if (window.isDestroyed()) return;
    try {
      // Opacity is set before hide so a later programmatic show cannot expose a frame before the
      // show listener puts it away again. The opacity is restored only after Touch ID succeeds.
      window.setOpacity(0);
    } catch {
      // Hiding remains useful if Electron cannot change opacity on a particular native window.
    }
    try {
      window.hide();
    } catch {
      dependencies.logger.warn("[app-lock] could not hide a window while locked");
    }
  };

  const removeWindow = (window: DesktopAppLockWindow) => {
    const record = records.get(window);
    if (!record) return;
    records.delete(window);
    record.removeShowListener();
    record.removeClosedListener();
  };

  const registerWindow = (window: DesktopAppLockWindow) => {
    if (records.has(window) || window.isDestroyed()) return;
    let record!: WindowRecord;
    const removeShowListener = dependencies.onWindowShow(window, () => {
      if (!locked || window.isDestroyed()) return;
      record.showAfterUnlock = true;
      conceal(window);
    });
    const removeClosedListener = dependencies.onWindowClosed(window, () => removeWindow(window));
    let originalOpacity = 1;
    try {
      originalOpacity = window.getOpacity();
    } catch {
      dependencies.logger.warn("[app-lock] could not read a window opacity");
    }
    record = {
      originalOpacity,
      showAfterUnlock: locked && window.isVisible(),
      removeShowListener,
      removeClosedListener,
    };
    records.set(window, record);
    if (locked) conceal(window);
  };

  const stopIdleMonitoring = () => {
    if (idleTimer === undefined) return;
    dependencies.clearInterval(idleTimer);
    idleTimer = undefined;
  };

  const checkIdle = () => {
    if (!enabled || locked || disposed) return;
    let idleSeconds: number;
    try {
      idleSeconds = dependencies.systemIdleSeconds();
    } catch {
      dependencies.logger.warn("[app-lock] system idle time is unavailable; locking until Touch ID succeeds");
      lock("idle-status-unavailable");
      return;
    }
    if (!Number.isFinite(idleSeconds) || idleSeconds < 0) return;
    // Touch ID itself may not reset the operating-system idle counter. Count time since successful
    // unlock as a fresh baseline, while still respecting any later system input that resets idle.
    const idleMs = Math.min(idleSeconds * 1_000, Math.max(0, dependencies.now() - lastUnlockAt));
    if (idleMs >= idleMinutes * 60_000) lock("idle");
  };

  const startIdleMonitoring = () => {
    if (!enabled || locked || idleTimer !== undefined || disposed) return;
    idleTimer = dependencies.setInterval(checkIdle, CHECK_IDLE_INTERVAL_MS);
  };

  const unlockAfterTouchID = () => {
    if (!locked || disposed) return;
    locked = false;
    authenticating = false;
    retryAfter = 0;
    lastUnlockAt = dependencies.now();
    for (const [window, record] of records) {
      if (window.isDestroyed()) {
        removeWindow(window);
        continue;
      }
      try {
        window.setOpacity(record.originalOpacity);
      } catch {
        dependencies.logger.warn("[app-lock] could not restore a window after unlock");
      }
      const shouldShow = record.showAfterUnlock;
      record.showAfterUnlock = false;
      if (shouldShow) {
        try {
          window.show();
        } catch {
          dependencies.logger.warn("[app-lock] could not restore a window after unlock");
        }
      }
    }
    dependencies.logger.info("[app-lock] unlocked after owner authentication");
    notifyLockState();
    startIdleMonitoring();
  };

  const attemptUnlock = async (trigger: "startup" | "idle" | "screen-unlock" | "activate") => {
    if (!locked || operatingSystemLocked || disposed) return;
    if (dependencies.mayPromptTouchID && !dependencies.mayPromptTouchID()) {
      if (!promptRefusalLogged) {
        promptRefusalLogged = true;
        dependencies.logger.info(
          "[app-lock] background acceptance mode: Touch ID is not requested; windows stay locked",
        );
      }
      return;
    }
    if (authenticating) {
      if (trigger === "screen-unlock") retryAfterAuthentication = true;
      return;
    }
    if (trigger === "activate" && dependencies.now() < retryAfter) return;
    authenticating = true;
    const promptGeneration = authenticationGeneration;
    try {
      const availability = dependencies.canAuthenticate();
      if (!(typeof availability === "boolean" ? availability : await availability)) {
        dependencies.logger.warn("[app-lock] Touch ID and password authentication are unavailable; windows remain locked");
        return;
      }
      if (promptGeneration !== authenticationGeneration || operatingSystemLocked || disposed) return;
      await dependencies.authenticate(AUTHENTICATION_REASON);
      if (promptGeneration !== authenticationGeneration || operatingSystemLocked) return;
      unlockAfterTouchID();
    } catch {
      retryAfter = dependencies.now() + RETRY_AFTER_CANCEL_MS;
      dependencies.logger.info("[app-lock] authentication was cancelled or failed; windows remain locked");
    } finally {
      authenticating = false;
      if (retryAfterAuthentication && !operatingSystemLocked && locked && !disposed) {
        retryAfterAuthentication = false;
        void attemptUnlock("screen-unlock");
      }
    }
  };

  const lock = (reason: "enabled" | "idle" | "idle-status-unavailable" | "screen-lock") => {
    if (!enabled || !supportedPlatform || disposed) return;
    if (!locked) {
      locked = true;
      stopIdleMonitoring();
      for (const [window, record] of records) {
        if (window.isDestroyed()) {
          removeWindow(window);
          continue;
        }
        try {
          record.originalOpacity = window.getOpacity();
        } catch {
          dependencies.logger.warn("[app-lock] could not read a window opacity");
        }
        record.showAfterUnlock = window.isVisible();
        conceal(window);
      }
      dependencies.logger.info(`[app-lock] locked (${reason})`);
      notifyLockState();
    }
    if (reason !== "screen-lock") void attemptUnlock(reason === "idle" || reason === "idle-status-unavailable" ? "idle" : "startup");
  };

  for (const window of dependencies.windows()) registerWindow(window);
  const removeWindowCreated = dependencies.onWindowCreated(registerWindow);
  const removeActivate = dependencies.onActivate(() => onActivate());
  const removeScreenLocked = dependencies.onScreenLocked(() => {
    operatingSystemLocked = true;
    authenticationGeneration += 1;
    retryAfterAuthentication = false;
    cancelPrompt();
    lock("screen-lock");
  });
  const removeScreenUnlocked = dependencies.onScreenUnlocked(() => unlockFromScreenLock());
  if (enabled) {
    dependencies.logger.info("[app-lock] startup is locked until Touch ID succeeds");
    void attemptUnlock("startup");
  }
  startIdleMonitoring();

  // Dismissing the prompt must never keep a lock from engaging: a failing cancel is logged only.
  function cancelPrompt() {
    try {
      dependencies.cancelAuthentication?.();
    } catch {
      dependencies.logger.warn("[app-lock] could not dismiss the authentication prompt");
    }
  }

  function onActivate() {
    if (locked) void attemptUnlock("activate");
  }

  function unlockFromScreenLock() {
    operatingSystemLocked = false;
    if (locked) void attemptUnlock("screen-unlock");
  }

  return {
    status: () => ({ enabled, locked, idleMinutes, authenticating }),
    isLocked: () => locked,
    onLockStateChange: (listener) => {
      lockListeners.add(listener);
      return () => lockListeners.delete(listener);
    },
    requestUnlock: () => onActivate(),
    applySettings: (patch) => {
      if (typeof patch.appLockIdleMinutes === "number") idleMinutes = idleMinutesOrDefault(patch.appLockIdleMinutes);
      if (typeof patch.appLockEnabled === "boolean") {
        const wasEnabled = enabled;
        enabled = supportedPlatform && patch.appLockEnabled;
        if (enabled && !wasEnabled && !locked) lock("enabled");
        if (!enabled) stopIdleMonitoring();
        else startIdleMonitoring();
      }
    },
    lockForScreenLock: () => lock("screen-lock"),
    unlockFromScreenLock,
    onActivate,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      cancelPrompt();
      stopIdleMonitoring();
      removeWindowCreated();
      removeActivate();
      removeScreenLocked();
      removeScreenUnlocked();
      lockListeners.clear();
      for (const window of records.keys()) removeWindow(window);
    },
  };
}
