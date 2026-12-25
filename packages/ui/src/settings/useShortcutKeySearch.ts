import { useCallback, useEffect, useState } from "react";
import {
  DICTATION_SHORTCUT_COMMAND_IDS,
  SHORTCUT_COMMANDS,
  SPLIT_VIEW_SHORTCUT_COMMAND_IDS,
  type ShortcutCommandId,
} from "@orvlet/shared";
import { recordShortcutBinding, type EffectiveShortcutBindings } from "@/shortcuts/bindings.js";
import { isSamePhysicalBinding } from "@/shortcuts/conflicts.js";

/**
 * The shortcut table's rows for a text query and a captured key combination: text matches the
 * command id or its label; the combination matches when any of the command's bindings is the same
 * physical key (Ctrl+M on Windows matches CmdOrCtrl+M). Internal and desktop-only commands are hidden.
 */
export function filterShortcutCommands(options: {
  query: string;
  keyBinding: string | null;
  effective: EffectiveShortcutBindings;
  isDesktop: boolean;
  commandLabel: (commandId: ShortcutCommandId) => string;
}): (typeof SHORTCUT_COMMANDS)[number][] {
  const keyword = options.query.trim().toLowerCase();
  const { keyBinding, effective, isDesktop, commandLabel } = options;
  return SHORTCUT_COMMANDS.filter((entry) => {
    // These internal shortcuts retain conflict checking but are excluded from the settings UI.
    if (entry.id === "openOnboarding" || entry.id === "toggleInterfaceMode") return false;
    // View ▸ Split View exists only in the desktop app (specs/desktop-windows.md).
    if (!isDesktop && (SPLIT_VIEW_SHORTCUT_COMMAND_IDS as readonly string[]).includes(entry.id)) {
      return false;
    }
    // Voice input runs in the desktop app's native helper (specs/voice-input.md).
    if (!isDesktop && (DICTATION_SHORTCUT_COMMAND_IDS as readonly string[]).includes(entry.id)) {
      return false;
    }
    const matchesText =
      !keyword ||
      entry.id.toLowerCase().includes(keyword) ||
      commandLabel(entry.id).toLowerCase().includes(keyword);
    const matchesKey =
      keyBinding === null ||
      (effective[entry.id] ?? []).some((binding) => isSamePhysicalBinding(binding, keyBinding));
    return matchesText && matchesKey;
  });
}

export interface ShortcutKeySearch {
  /** Armed mode: Waiting for the user to press the combination key. */
  armed: boolean;
  /** The key combination (null = keyboard filter not enabled). Key presses are managed by the page's armed state. */
  binding: string | null;
  /** Toggle the armed mode. Before enabling it, the caller must first cancel the inline recording (interdependent, see ShortcutSettingsSection). */
  toggle: () => void;
  /** Remove the armed state (keep the filter from the captured combination). */
  disarm: () => void;
  /** Remove the captured combination (filter returns to plain text). */
  clear: () => void;
}

/**
 * State machine for the page's "search by key combination" (matching VSCode's keyboard shortcut behavior:
 * Escape leaves the armed state; Backspace clears the captured combination; every other event is captured by the internal recorder
 * (including the platform-specific one); on success it leaves the armed state, and the filter is kept until cleared manually.
 * Bare letter keys, which cannot appear as a key in the command table (the recorder deems them invalid), are silently ignored while waiting for the next valid combination.
 * Filters are compared via conflicts.isSamePhysicalBinding (the physical key, e.g. on Windows
 * Ctrl+m ≡ CmdOrCtrl+m); conflict detection is described in the same table.
 */
export function useShortcutKeySearch(): ShortcutKeySearch {
  const [armed, setArmed] = useState(false);
  const [binding, setBinding] = useState<string | null>(null);

  useEffect(() => {
    if (!armed) {
      return;
    }
    function handleKeySearchKeydown(event: KeyboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setArmed(false);
        return;
      }
      if (event.key === "Backspace") {
        setBinding(null);
        return;
      }
      const result = recordShortcutBinding(event);
      if (result.kind !== "binding") {
        return;
      }
      setBinding(result.binding);
      setArmed(false);
    }

    window.addEventListener("keydown", handleKeySearchKeydown, true);
    return () => {
      window.removeEventListener("keydown", handleKeySearchKeydown, true);
    };
  }, [armed]);

  const toggle = useCallback(() => setArmed((current) => !current), []);
  const disarm = useCallback(() => setArmed(false), []);
  const clear = useCallback(() => setBinding(null), []);

  return { armed, binding, toggle, disarm, clear };
}
