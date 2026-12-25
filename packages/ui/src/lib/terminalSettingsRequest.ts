// Row 2942 (specs/ui-in-context-settings.md "P4-1"): a one-shot request to open the terminal panel's header settings popover.
// Settings > Terminal in the new layout raises it and returns to the workspace; App opens the terminal panel, and the header menu
// consumes the request when it mounts or at once if mounted.
let pending = false;
const listeners = new Set<() => void>();

export function requestOpenTerminalSettings(): void {
  pending = true;
  for (const listener of [...listeners]) listener();
}

/** Returns true once per request. */
export function consumeTerminalSettingsRequest(): boolean {
  const was = pending;
  pending = false;
  return was;
}

/** True while a request has not been consumed (does not consume it). */
export function hasTerminalSettingsRequest(): boolean {
  return pending;
}

export function observeTerminalSettingsRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
