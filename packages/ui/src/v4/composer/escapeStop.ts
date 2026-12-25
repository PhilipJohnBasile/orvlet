// composer parity: Esc → stop decision (pure function, no host dependency).
export function shouldIgnoreEscapeForStopGeneration(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) {
    return true;
  }

  const path = event.composedPath();
  return path.some((target) => {
    if (!target || typeof target !== "object") {
      return false;
    }

    const maybeElement = target as {
      dataset?: { slot?: string };
      getAttribute?: (name: string) => string | null;
    };
    return (
      // Cmd/Ctrl+P file picker: when closed with Escape, the same event continues.
      // Locate the window and identify the Radix/Dialog event path, skipping the stop task to avoid the "Closing Window" error being raised.
      maybeElement.dataset?.slot === "dialog-content" ||
      maybeElement.getAttribute?.("role") === "dialog"
    );
  });
}
