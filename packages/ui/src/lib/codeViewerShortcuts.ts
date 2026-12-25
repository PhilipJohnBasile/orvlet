// Viewer-scoped shortcut extension (specs/review-and-diff.md). These bindings apply only while the file
// viewer has focus, so they live beside the global table in @orvlet/shared instead of inside it, and
// are checked against it so they never shadow a global default.
import { SHORTCUT_COMMANDS } from "@orvlet/shared";
import {
  isAppleKeyboardPlatform,
  matchesPrimaryShortcut,
  type KeyboardShortcutPlatformInfo,
} from "@/lib/keyboardShortcuts.js";

export interface CodeViewerShortcutEntry {
  readonly id: "codeViewerGoToLine";
  /** Serialized like the global table; `CmdOrCtrl+l` is ⌘L on macOS (Xcode convention). */
  readonly macBinding: string;
  readonly otherBinding: string;
}

export const CODE_VIEWER_SHORTCUTS: readonly CodeViewerShortcutEntry[] = [
  { id: "codeViewerGoToLine", macBinding: "CmdOrCtrl+l", otherBinding: "CmdOrCtrl+g" },
];

/** Global default bindings that a viewer binding would collide with on some platform. */
export function findCodeViewerShortcutConflicts(): string[] {
  const globalBindings = new Set(
    SHORTCUT_COMMANDS.filter((entry) => entry.scope !== "composer").flatMap(
      (entry) => entry.defaultBindings,
    ),
  );
  return CODE_VIEWER_SHORTCUTS.flatMap((entry) =>
    [entry.macBinding, entry.otherBinding].filter((binding) => globalBindings.has(binding)),
  );
}

export function isCodeViewerGoToLineShortcut(
  event: { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  platformInfo?: KeyboardShortcutPlatformInfo,
): boolean {
  return matchesPrimaryShortcut(event, isAppleKeyboardPlatform(platformInfo) ? "l" : "g", platformInfo);
}

export function formatCodeViewerGoToLineShortcut(platformInfo?: KeyboardShortcutPlatformInfo): string {
  return isAppleKeyboardPlatform(platformInfo) ? "⌘ L" : "Ctrl+G";
}

/** Parses `line` or `line:column`; returns null for anything else or a line outside 1..lineCount. */
export function parseGoToLineInput(
  input: string,
  lineCount: number,
): { line: number; column: number | null } | null {
  const match = /^\s*(\d+)\s*(?::\s*(\d+)\s*)?$/.exec(input);
  if (!match) {
    return null;
  }
  const line = Number(match[1]);
  if (!Number.isSafeInteger(line) || line < 1 || line > Math.max(1, lineCount)) {
    return null;
  }
  const column = match[2] === undefined ? null : Number(match[2]);
  return { line, column: column && column > 0 ? column : null };
}
