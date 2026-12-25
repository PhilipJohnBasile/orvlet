/**
 * Shortcut display labels — chord string → platform display formatting.
 * Split out of bindings.ts (the display layer is independent of matching/recording/conflict, and bindings.ts has a max-lines restriction).
 */
import { parseShortcutBinding } from "@orvlet/shared";

import {
  isAppleKeyboardPlatform,
  type KeyboardShortcutPlatformInfo,
} from "../lib/keyboardShortcuts.js";

/** Display names of named keys: arrow glyphs, "Esc", and ⇥ for Tab on Apple keyboards. */
const NAMED_KEY_LABELS: Readonly<Record<string, string>> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Escape: "Esc",
};

function namedKeyLabel(key: string, isApple: boolean): string {
  if (key === "Tab") return isApple ? "⇥" : "Tab";
  return NAMED_KEY_LABELS[key] ?? key;
}

/**
 * Chord string → key tokens (for the settings page keycap rendering: macOS ["⇧","⌘","P"],
 * Windows/Linux ["Ctrl","Shift","P"]). Label display and keycap rendering share the same token sequence;
 * only this part is shared; each token renders an independent Kbd element whose size does not change with its content.
 */
export function formatShortcutBindingLabelParts(
  binding: string,
  platformInfo?: KeyboardShortcutPlatformInfo,
): string[] {
  const parsed = parseShortcutBinding(binding);
  if (parsed === null) {
    return [binding];
  }

  const isApple = isAppleKeyboardPlatform(platformInfo);
  const displayKey =
    parsed.key === "=" ? "+" : parsed.key.length === 1 ? parsed.key.toUpperCase() : namedKeyLabel(parsed.key, isApple);

  if (isApple) {
    // Apple modifier key order: ⌃ ⌥ ⇧ ⌘
    const parts: string[] = [];
    if (parsed.altGr) {
      parts.push("⌃", "⌥");
    } else {
      if (parsed.ctrl) {
        parts.push("⌃");
      }
      if (parsed.alt) {
        parts.push("⌥");
      }
    }
    if (parsed.shift) {
      parts.push("⇧");
    }
    if (parsed.cmdOrCtrl) {
      parts.push("⌘");
    }
    parts.push(displayKey);
    return parts;
  }

  const parts: string[] = [];
  if (parsed.cmdOrCtrl || parsed.ctrl) {
    parts.push("Ctrl");
  }
  if (parsed.altGr) {
    parts.push("Alt");
  } else if (parsed.alt) {
    parts.push("Alt");
  }
  if (parsed.shift) {
    parts.push("Shift");
  }
  parts.push(displayKey);
  return parts;
}

/**
 * Chord string → platform display label. macOS uses symbolic style (⌘K, ⌃⌥⇧⌘P); Windows/Linux uses
 * Ctrl+Shift+P style; "=" is shown as "+" (zoom keys keep their original names).
 */
export function formatShortcutBindingLabel(
  binding: string,
  platformInfo?: KeyboardShortcutPlatformInfo,
): string {
  return formatShortcutBindingLabelParts(binding, platformInfo).join(
    isAppleKeyboardPlatform(platformInfo) ? " " : "+",
  );
}
