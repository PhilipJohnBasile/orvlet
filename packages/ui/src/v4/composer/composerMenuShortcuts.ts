// Direct menu shortcuts in the composer (specs/keyboard-navigation.md, "Menus: number keys", row 1940):
// with the cursor in the composer, ⇧⌘M opens the permission mode menu, ⇧⌘I the model menu and ⇧⌘E the
// effort menu (Ctrl+Shift off Apple). They are composer-scoped commands, so the same keys keep their
// global meaning (Agent Manager on ⇧⌘E) everywhere else, and each can be rebound in Settings.
import { useEffect, useRef } from "react";
import type { ShortcutCommandId } from "@orvlet/shared";
import { matchesShortcutBinding, type EffectiveShortcutBindings } from "@/shortcuts/bindings.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";
import type { V4ComposerConfigPicker } from "@/v4/composer/configPickerState.js";

export const COMPOSER_MENU_SHORTCUTS: ReadonlyArray<{ command: ShortcutCommandId; picker: V4ComposerConfigPicker }> = [
  { command: "composerOpenPermissionModeMenu", picker: "mode" },
  { command: "composerOpenModelMenu", picker: "model" },
  { command: "composerOpenEffortMenu", picker: "thought" },
];

/** The picker a key press opens, or null. Pure; the caller decides where the focus must be. */
export function resolveComposerMenuShortcut(
  event: Parameters<typeof matchesShortcutBinding>[0] & { defaultPrevented?: boolean },
  effective: EffectiveShortcutBindings,
): V4ComposerConfigPicker | null {
  if (event.defaultPrevented || event.repeat || event.isComposing) return null;
  for (const entry of COMPOSER_MENU_SHORTCUTS) {
    for (const binding of effective[entry.command] ?? []) {
      if (matchesShortcutBinding(event, binding)) return entry.picker;
    }
  }
  return null;
}

export function useComposerMenuShortcuts(params: {
  inputSelector: string;
  disabled: boolean;
  onOpenPicker: (picker: V4ComposerConfigPicker) => void;
}): void {
  const effective = useEffectiveShortcutBindings();
  const ref = useRef({ effective, onOpenPicker: params.onOpenPicker, disabled: params.disabled });
  ref.current = { effective, onOpenPicker: params.onOpenPicker, disabled: params.disabled };
  const { inputSelector } = params;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (ref.current.disabled) return;
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(inputSelector)) return;
      const picker = resolveComposerMenuShortcut(event, ref.current.effective);
      if (!picker) return;
      event.preventDefault();
      event.stopPropagation();
      ref.current.onOpenPicker(picker);
    };
    const onMenuRedirect = (event: Event) => ref.current.onOpenPicker((event as CustomEvent<V4ComposerConfigPicker>).detail);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener(OPEN_COMPOSER_PICKER_EVENT, onMenuRedirect);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener(OPEN_COMPOSER_PICKER_EVENT, onMenuRedirect);
    };
  }, [inputSelector]);
}

export const OPEN_COMPOSER_PICKER_EVENT = "orvlet:open-composer-picker";

/**
 * The composer picker to open instead of a native-menu command, when the cursor is in the composer input
 * and a composer menu shortcut is bound to the same key as the command; otherwise null.
 */
export function composerPickerForMenuCommand(
  commandId: ShortcutCommandId,
  effective: EffectiveShortcutBindings,
  active: Element | null,
): V4ComposerConfigPicker | null {
  if (!active?.closest('[data-testid="v4-composer-input"]')) return null;
  const keys = new Set(effective[commandId] ?? []);
  for (const entry of COMPOSER_MENU_SHORTCUTS) {
    if ((effective[entry.command] ?? []).some((binding) => keys.has(binding))) return entry.picker;
  }
  return null;
}
