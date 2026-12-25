// Hardware keypad (specs/hardware-keypad-adapter.md): system-wide shortcuts for the keys a macro
// keypad sends, each running one Orvlet action. Registered only while the feature is on and no
// shortcut is being recorded. Electron-free (globalShortcut is injected) so it is testable.
import {
  KEYPAD_FOCUS_REQUIRED_ACTIONS,
  normalizeKeypadBindings,
  type KeypadAction,
  type KeypadBinding,
  type KeypadStatus,
} from "@orvlet/shared/hardware-keypad";
import type { ShortcutCommandId } from "@orvlet/shared";
import type { GlobalShortcutLike } from "./desktopQuickEntry.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface KeypadSettings {
  enabled: boolean;
  bindings: readonly KeypadBinding[];
}

export interface KeypadActionDeps {
  /** An Orvlet main window is the focused window of the frontmost app. */
  isOrvletFocused: () => boolean;
  showOrvlet: () => void;
  newTask: () => void;
  toggleQuickEntry: () => void;
  sendWindowCommand: (commandId: ShortcutCommandId) => void;
}

/** Runs one action. Approve and deny act only when Orvlet was already in front. */
export function runKeypadAction(action: KeypadAction, deps: KeypadActionDeps): void {
  if (KEYPAD_FOCUS_REQUIRED_ACTIONS.has(action) && !deps.isOrvletFocused()) {
    deps.showOrvlet();
    deps.sendWindowCommand("nextAttentionTask");
    return;
  }
  switch (action) {
    case "show-orvlet":
      deps.showOrvlet();
      return;
    case "new-task":
      deps.newTask();
      return;
    case "quick-entry":
      deps.toggleQuickEntry();
      return;
    case "next-attention-task":
      deps.showOrvlet();
      deps.sendWindowCommand("nextAttentionTask");
      return;
    case "approve-pending":
      deps.sendWindowCommand("approvePendingRequest");
      return;
    case "deny-pending":
      deps.sendWindowCommand("denyPendingRequest");
      return;
    case "toggle-sidebar":
      deps.showOrvlet();
      deps.sendWindowCommand("toggleSidebar");
      return;
    case "toggle-terminal":
      deps.showOrvlet();
      deps.sendWindowCommand("toggleTerminal");
      return;
  }
}

export function createHardwareKeypad(deps: {
  globalShortcut: GlobalShortcutLike;
  run: (action: KeypadAction) => void;
  logger: Logger;
}) {
  let settings: KeypadSettings = { enabled: false, bindings: [] };
  let suspended = false;
  let registered: Array<{ action: KeypadAction; accelerator: string }> = [];
  let failed: KeypadStatus["failed"] = [];

  function unregisterAll(): void {
    for (const binding of registered) {
      try {
        deps.globalShortcut.unregister(binding.accelerator);
      } catch (error) {
        deps.logger.warn("[keypad] unregister failed", error);
      }
    }
    registered = [];
  }

  function reconcile(): void {
    unregisterAll();
    failed = [];
    if (!settings.enabled || suspended) return;
    const normalized = normalizeKeypadBindings(settings.bindings);
    failed = normalized.problems.map((problem) => ({ ...problem }));
    for (const binding of normalized.bindings) {
      let ok = false;
      try {
        ok = deps.globalShortcut.register(binding.accelerator, () => deps.run(binding.action));
      } catch (error) {
        deps.logger.warn("[keypad] register threw", error);
      }
      if (ok) registered.push({ action: binding.action, accelerator: binding.accelerator });
      else failed.push({ action: binding.action, accelerator: binding.accelerator, reason: "in-use" });
    }
    deps.logger.info(`[keypad] ${registered.length} key(s) registered, ${failed.length} not`);
  }

  return {
    apply(next: KeypadSettings): void {
      settings = { enabled: next.enabled, bindings: [...next.bindings] };
      reconcile();
    },
    setSuspended(next: boolean): void {
      if (suspended === next) return;
      suspended = next;
      reconcile();
    },
    status(): KeypadStatus {
      return { enabled: settings.enabled, registered: [...registered], failed: [...failed] };
    },
    dispose(): void {
      unregisterAll();
      settings = { enabled: false, bindings: [] };
    },
  };
}
