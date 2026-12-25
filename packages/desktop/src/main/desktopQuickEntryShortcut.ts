// Quick Entry shortcut registration (specs/desktop-windows.md, section 3).
import {
  defaultQuickEntryShortcut,
  validateQuickEntryShortcut,
  type QuickEntryStatus,
} from "@orvlet/shared";
import type { GlobalShortcutLike, QuickEntrySettings } from "./desktopQuickEntryTypes.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export function createQuickEntryShortcutRegistration(deps: {
  globalShortcut: GlobalShortcutLike;
  onTrigger: () => void;
  logger: Logger;
  /** Shortcut used when the setting has none (Quick Entry's by default); Appshots reuse this. */
  defaultShortcut?: () => string;
  /** Log prefix. */
  scope?: string;
}) {
  const scope = deps.scope ?? "quick-entry";
  let settings: QuickEntrySettings = { enabled: false };
  let suspended = false;
  let registered: string | null = null;
  let error: QuickEntryStatus["error"] = null;

  const effectiveShortcut = () => settings.shortcut ?? (deps.defaultShortcut ?? defaultQuickEntryShortcut)();

  function unregister(): void {
    if (!registered) return;
    try {
      deps.globalShortcut.unregister(registered);
    } catch (unregisterError) {
      deps.logger.warn(`[${scope}] unregister failed`, unregisterError);
    }
    registered = null;
  }

  function reconcile(): void {
    unregister();
    error = null;
    if (!settings.enabled || suspended) return;
    const shortcut = effectiveShortcut();
    const validation = validateQuickEntryShortcut(shortcut);
    if (!validation.ok) {
      error = "invalid";
      deps.logger.warn(`[${scope}] invalid shortcut (${validation.reason})`);
      return;
    }
    let ok = false;
    try {
      ok = deps.globalShortcut.register(shortcut, deps.onTrigger);
    } catch (registerError) {
      deps.logger.warn(`[${scope}] register threw`, registerError);
    }
    if (ok) {
      registered = shortcut;
      deps.logger.info(`[${scope}] registered ${shortcut}`);
    } else {
      error = "in-use";
      deps.logger.warn(`[${scope}] ${shortcut} is taken by the system or another app`);
    }
  }

  return {
    apply(next: QuickEntrySettings): void {
      const normalized: QuickEntrySettings = {
        enabled: next.enabled,
        ...(next.shortcut ? { shortcut: next.shortcut } : {}),
      };
      const unchanged =
        normalized.enabled === settings.enabled && normalized.shortcut === settings.shortcut;
      // An unchanged setting is re-registered only when it is enabled but not registered yet
      // (for example another app released the shortcut).
      if (unchanged && (registered !== null || !normalized.enabled || suspended)) {
        return;
      }
      settings = normalized;
      reconcile();
    },
    setSuspended(next: boolean): void {
      if (suspended === next) return;
      suspended = next;
      reconcile();
    },
    status(): QuickEntryStatus {
      return {
        supported: true,
        enabled: settings.enabled,
        shortcut: effectiveShortcut(),
        registered: registered !== null,
        error: settings.enabled && !suspended ? error : null,
      };
    },
    dispose(): void {
      unregister();
      settings = { enabled: false };
    },
  };
}

