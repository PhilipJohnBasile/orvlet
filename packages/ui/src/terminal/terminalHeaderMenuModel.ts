/** Pure rules for the terminal header settings menu (specs/ui-in-context-settings.md, P4-1). */

/** Same normalisation as Settings → Terminal: trimmed; empty means "use the default font". */
export function normalizeTerminalFontFamily(value: string): string {
  return value.trim();
}

/** True when saving would change the stored value. */
export function terminalFontFamilyChanged(stored: string | undefined, draft: string): boolean {
  return normalizeTerminalFontFamily(draft) !== (stored ?? "").trim();
}

/** Turning keep-running off with live background shells needs confirmation (and ends them). */
export function keepRunningOffNeedsConfirm(running: number, otherVersion: boolean): boolean {
  return running > 0 || otherVersion;
}
