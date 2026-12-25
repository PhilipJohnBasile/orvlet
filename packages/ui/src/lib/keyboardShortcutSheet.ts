// Rows of the Keyboard Shortcuts sheet (Help ▸ Keyboard Shortcuts, specs/native-desktop-edges.md),
// generated from SHORTCUT_COMMANDS and the user's effective bindings. Pure.
import {
  resolveMacosMenuDefaultBinding,
  SHORTCUT_COMMANDS,
  type ShortcutCommandId,
} from "@orvlet/shared";

/** Commands kept out of the settings page are kept out of the sheet too. */
export const HIDDEN_SHEET_COMMANDS: ReadonlySet<ShortcutCommandId> = new Set([
  "openOnboarding",
  "toggleInterfaceMode",
]);

export interface KeyboardShortcutSheetRow {
  commandId: ShortcutCommandId;
  label: string;
  bindings: string[];
  /** Display text of every binding (for search), e.g. "⌘K ⇧⌘P". */
  keysText: string;
}

export function buildKeyboardShortcutSheetRows(input: {
  effective: Readonly<Record<string, readonly string[]>>;
  overrides: Readonly<Record<string, readonly string[]>> | undefined;
  isApple: boolean;
  label: (commandId: ShortcutCommandId) => string;
  formatBinding: (binding: string) => string;
}): KeyboardShortcutSheetRow[] {
  return SHORTCUT_COMMANDS.filter((entry) => !HIDDEN_SHEET_COMMANDS.has(entry.id)).map((entry) => {
    let bindings = [...(input.effective[entry.id] ?? [])];
    if (bindings.length === 0 && input.isApple) {
      const menuDefault = resolveMacosMenuDefaultBinding(entry.id, input.overrides as Record<string, readonly string[]> | undefined);
      if (menuDefault) bindings = [menuDefault];
    }
    return {
      commandId: entry.id,
      label: input.label(entry.id),
      bindings,
      keysText: bindings.map(input.formatBinding).join(" "),
    };
  });
}

/** Case-insensitive match on the command name or on the key text ("⌘K", "ctrl+k"). */
export function filterKeyboardShortcutSheetRows(
  rows: readonly KeyboardShortcutSheetRow[],
  query: string,
): KeyboardShortcutSheetRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...rows];
  const compactNeedle = needle.replace(/\s+/gu, "");
  return rows.filter(
    (row) =>
      row.label.toLowerCase().includes(needle) ||
      row.keysText.toLowerCase().replace(/\s+/gu, "").includes(compactNeedle),
  );
}
