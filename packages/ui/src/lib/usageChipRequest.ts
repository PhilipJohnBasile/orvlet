// Row 2945 (specs/ui-in-context-settings.md "P4-4"): a one-shot request to open the status-bar usage chip popover.
// Settings > Usage in the new layout raises it and returns to the workspace; the chip consumes it when it mounts or at once if mounted.
let pending = false;
const listeners = new Set<() => void>();

export function requestOpenUsageChip(): void {
  pending = true;
  for (const listener of [...listeners]) listener();
}

/** Returns true once per request. */
export function consumeUsageChipRequest(): boolean {
  const was = pending;
  pending = false;
  return was;
}

export function observeUsageChipRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
