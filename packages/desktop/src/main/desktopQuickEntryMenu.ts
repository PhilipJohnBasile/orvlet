// Row 2451: View ▸ Quick Entry… shows the floating panel next to the command palette, so the panel is
// reachable without the global shortcut (and where a shortcut is unavailable).
import type { MenuItemConstructorOptions } from "electron";

export function quickEntryViewMenuItem(options: {
  label: string;
  quickEntryEnabled?: boolean;
  showQuickEntry?: () => void;
}): MenuItemConstructorOptions[] {
  if (!options.quickEntryEnabled || !options.showQuickEntry) return [];
  const show = options.showQuickEntry;
  return [{ id: "quick-entry", label: options.label, click: () => show() }];
}
