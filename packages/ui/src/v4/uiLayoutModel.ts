import { normalizeUiLayout, type UiLayout } from "@/lib/settingsRedirects.js";

/** P6-3: the in-context entries are unconditional; a stored legacy "classic" reads as "new". */
export function showsInContextEntries(value: unknown): boolean {
  return normalizeUiLayout(value) === ("new" satisfies UiLayout);
}
