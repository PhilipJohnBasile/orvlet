import { composerPickerForMenuCommand, OPEN_COMPOSER_PICKER_EVENT } from "@/v4/composer/composerMenuShortcuts.js";
import { useEffect, useMemo, useRef } from "react";
import { isUnassignedShortcutCommand, parseShortcutRules, resolveRuleCommand, scriptCommandActionId } from "@orvlet/shared/shortcut-rules";
import { requestRunProjectAction } from "@/environments/runProjectActionEvents.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { readShortcutWhenContext } from "@/shortcuts/whenContext.js";
import { SHORTCUT_COMMANDS, type ShortcutCommandId } from "@orvlet/shared";
import {
  isEditableShortcutEventTarget,
  isShiftOnlyPrintableBinding,
  isShortcutRecordingActive,
  matchesShortcutBinding,
} from "@/shortcuts/bindings.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { addAppControlShortcutListener } from "@/app-control/appControlRequests.js";
import { isLeaderOverlayOpen } from "@/shortcuts/leaderOverlayStore.js";

/** Window-level shortcut handler table: command ID → rebinding; null/undefined means the command is currently unavailable. */
type AppKeyboardHandlers = Partial<Record<ShortcutCommandId, (() => void) | null>>;

/** The handler tables of every mounted `useAppKeyboard` (the shell and the task quick commands). */
const mountedHandlerTables = new Set<{ current: { handlers: AppKeyboardHandlers } }>();

/**
 * Runs a window command through the same handler its shortcut runs (the leader key, row 1663).
 * Returns false when no mounted table has a handler for it right now.
 */
export function runAppKeyboardCommand(commandId: ShortcutCommandId): boolean {
  for (const table of mountedHandlerTables) {
    const handler = table.current.handlers[commandId];
    if (handler) {
      handler();
      return true;
    }
  }
  return false;
}

/**
 * A native menu item and the renderer keydown listener can both see one key press (the menu shows the
 * same accelerator). A menu command for the command the keyboard just ran is the same press and is dropped.
 */
export const MENU_SHORTCUT_DUPLICATE_WINDOW_MS = 300;

export function isDuplicateMenuShortcutCommand(
  lastKeyboardDispatch: { commandId: ShortcutCommandId; at: number } | null,
  commandId: ShortcutCommandId,
  now: number,
): boolean {
  return (
    lastKeyboardDispatch !== null &&
    lastKeyboardDispatch.commandId === commandId &&
    now - lastKeyboardDispatch.at >= 0 &&
    now - lastKeyboardDispatch.at < MENU_SHORTCUT_DUPLICATE_WINDOW_MS
  );
}

/** Mouse button 3 is Back and 4 is Forward (DOM `MouseEvent.button`). */
export function resolveMouseNavigationCommand(
  button: number,
): Extract<ShortcutCommandId, "navigateBack" | "navigateForward"> | null {
  if (button === 3) return "navigateBack";
  if (button === 4) return "navigateForward";
  return null;
}

/**
 * Global keyboard dispatch for the shell: window keydown capture → normalization → command handler.
 *
 * - All keyboard knowledge lives in the shortcuts module (entry table + matching); this hook knows nothing about any specific key;
 * - when the handler is null/absent, don't preventDefault (so unavailable features can fall through to the browser's default behavior, such as history navigation);
 * - interaction is intentional: blocking at the capture stage ensures focus is not stolen by the browser's or desktop shell's default behavior when it lands in the ordinary page area;
 * - handlers/entries are read once from the ref — after changing a page's key bindings, the next keypress is dispatched with the new bindings.
 */
export function useAppKeyboard(handlers: AppKeyboardHandlers) {
  const effective = useEffectiveShortcutBindings();
  const platform = useOptionalPlatform();
  // Row 3194: keyboard rules from Settings > Keyboard; invalid rules are ignored there.
  const rulesText = useOptionalSettingsSnapshot()?.shortcutRulesText;
  const rules = useMemo(() => parseShortcutRules(rulesText ?? "").rules, [rulesText]);
  const stateRef = useRef({ handlers, effective, rules });
  stateRef.current = { handlers, effective, rules };
  const lastKeyboardDispatchRef = useRef<{ commandId: ShortcutCommandId; at: number } | null>(
    null,
  );
  useEffect(() => {
    mountedHandlerTables.add(stateRef);
    return () => {
      mountedHandlerTables.delete(stateRef);
    };
  }, []);
  // Commands that arrived from the main process (menu, app-command), for the mouse button dedupe.
  const lastMenuDispatchRef = useRef<{ commandId: ShortcutCommandId; at: number } | null>(null);

  // Native menu items (Settings…, View menu) run the same handlers as their shortcuts.
  // App control (specs/app-control-tools.md): an approved agent command runs the same handler.
  useEffect(
    () => addAppControlShortcutListener((commandId) => stateRef.current.handlers[commandId]?.()),
    [],
  );

  useEffect(() => {
    return platform?.onWindowShortcutCommand?.((commandId) => {
      if (isDuplicateMenuShortcutCommand(lastKeyboardDispatchRef.current, commandId, Date.now())) {
        return;
      }
      // A native menu accelerator that is also a composer menu shortcut (Cmd+Shift+E opens Agent Manager)
      // belongs to the composer while its input has the cursor (row 1940).
      const picker = composerPickerForMenuCommand(commandId, stateRef.current.effective, document.activeElement);
      if (picker) {
        window.dispatchEvent(new CustomEvent(OPEN_COMPOSER_PICKER_EVENT, { detail: picker }));
        return;
      }
      lastMenuDispatchRef.current = { commandId, at: Date.now() };
      stateRef.current.handlers[commandId]?.();
    });
  }, [platform]);

  useEffect(() => {
    function handleWindowKeydown(event: KeyboardEvent) {
      if (event.repeat || event.isComposing) {
        return;
      }
      // Shortcut recording: the recording listener registers later than this listener (at the same stage, first registered runs first), so it isn't a shortcut.
      // The recording overlay triggers the original command first, so the key rebind never succeeds (see the note on setShortcutRecordingActive).
      if (isShortcutRecordingActive()) {
        return;
      }
      // The leader overlay takes every key press while it is open (useLeaderKey).
      if (isLeaderOverlayOpen()) {
        return;
      }

      const { handlers: currentHandlers, effective: currentEffective, rules: currentRules } = stateRef.current;
      // A rule whose key and condition hold runs its command before the ordinary bindings.
      if (currentRules.length > 0) {
        const ruleCommand = resolveRuleCommand(currentRules, (key) => matchesShortcutBinding(event, key), readShortcutWhenContext(event.target, platform));
        if (ruleCommand && isUnassignedShortcutCommand(ruleCommand)) {
          return;
        }
        const scriptActionId = ruleCommand ? scriptCommandActionId(ruleCommand) : null;
        if (scriptActionId && requestRunProjectAction(scriptActionId)) {
          event.preventDefault();
          return;
        }
        const ruleHandler = ruleCommand ? currentHandlers[ruleCommand as ShortcutCommandId] : undefined;
        if (ruleHandler) {
          event.preventDefault();
          lastKeyboardDispatchRef.current = { commandId: ruleCommand as ShortcutCommandId, at: Date.now() };
          ruleHandler();
          return;
        }
      }
      // a pure Shift+printable (for example Shift+f) is the same physical event as "typing a capital letter",
      // Focus the edited element (chat input box / search box / terminal) when jumping via this kind of link, otherwise the user can't type the corresponding uppercase letters.
      const editableTarget = isEditableShortcutEventTarget(event.target);
      for (const entry of SHORTCUT_COMMANDS) {
        if (entry.channel !== "window") {
          continue;
        }
        // The composer drives the field via the input box's Lexical plugin; extra overhead, zero-perception global dispatch.
        if (entry.scope === "composer") {
          continue;
        }
        const handler = currentHandlers[entry.id];
        if (!handler) {
          continue;
        }
        // The composer's own menu shortcut owns this key while its input has the cursor (row 1940).
        if (event.target instanceof Element && composerPickerForMenuCommand(entry.id, currentEffective, event.target)) {
          continue;
        }
        // Undo/redo of app actions never steal the key from a text field (specs/app-ui-refresh-2026-10.md §4).
        if (editableTarget && entry.skipInEditable) {
          continue;
        }
        const bindings = currentEffective[entry.id];
        if (!bindings || bindings.length === 0) {
          continue;
        }
        for (const binding of bindings) {
          if (editableTarget && isShiftOnlyPrintableBinding(binding)) {
            continue;
          }
          if (matchesShortcutBinding(event, binding)) {
            event.preventDefault();
            lastKeyboardDispatchRef.current = { commandId: entry.id, at: Date.now() };
            handler();
            return;
          }
        }
      }
    }

    // Mouse Back / Forward buttons (specs/task-quick-actions.md §4); one click runs once.
    function handleMouseNavigation(event: MouseEvent) {
      const commandId = resolveMouseNavigationCommand(event.button);
      if (!commandId) return;
      const handler = stateRef.current.handlers[commandId];
      if (!handler) return;
      event.preventDefault();
      if (event.type !== "mouseup") return;
      const now = Date.now();
      if (isDuplicateMenuShortcutCommand(lastMenuDispatchRef.current, commandId, now)) return;
      lastKeyboardDispatchRef.current = { commandId, at: now };
      handler();
    }

    window.addEventListener("keydown", handleWindowKeydown, true);
    window.addEventListener("mousedown", handleMouseNavigation, true);
    window.addEventListener("mouseup", handleMouseNavigation, true);
    return () => {
      window.removeEventListener("keydown", handleWindowKeydown, true);
      window.removeEventListener("mousedown", handleMouseNavigation, true);
      window.removeEventListener("mouseup", handleMouseNavigation, true);
    };
  }, []);
}
