// Which main window a window-level command goes to (specs/desktop-windows.md). Menu commands and
// shortcuts without a sender window must reach a main window: the focused one when it is a main
// window, else the main window focused most recently. Auxiliary windows (Resource Manager, About,
// panels) never receive them, whatever their creation order.

export interface MainWindowFocusCandidate {
  readonly id: number;
  isDestroyed(): boolean;
}

/** Most recently focused main windows first; ids of closed windows are dropped when seen. */
export function createMainWindowFocusHistory() {
  let order: number[] = [];
  return {
    noteFocus(id: number): void {
      order = [id, ...order.filter((candidate) => candidate !== id)];
    },
    forget(id: number): void {
      order = order.filter((candidate) => candidate !== id);
    },
    recent(): readonly number[] {
      return order;
    },
  };
}

/** Pure choice of the command window. */
export function pickMainCommandWindow<T extends MainWindowFocusCandidate>(input: {
  focused: T | null;
  mainWindows: readonly T[];
  recentMainWindowIds: readonly number[];
}): T | null {
  const live = input.mainWindows.filter((candidate) => !candidate.isDestroyed());
  if (input.focused && !input.focused.isDestroyed() && live.includes(input.focused)) {
    return input.focused;
  }
  for (const id of input.recentMainWindowIds) {
    const recent = live.find((candidate) => candidate.id === id);
    if (recent) return recent;
  }
  return live[0] ?? null;
}

type CommandWindow = import("electron").BrowserWindow;
let mainCommandWindowResolver: (() => CommandWindow | null) | null = null;

/** Main process startup registers how to find the main command window. */
export function setMainCommandWindowResolver(resolver: () => CommandWindow | null): void {
  mainCommandWindowResolver = resolver;
}

/** The main window a window-level command goes to, or null before startup registered a resolver. */
export function getMainCommandWindow(): CommandWindow | null {
  return mainCommandWindowResolver?.() ?? null;
}

// The floating browser preview (specs/browser-picture-in-picture.md, Lifecycle 8) is not a main
// window. It has no renderer API and shows no task UI, but it can hold key focus while every main
// window is minimized or hidden, so commands, attention and the main window list look past it.
let floatingPreviewWindowPredicate: ((window: MainWindowFocusCandidate) => boolean) | null = null;

/** Main process startup registers how to recognize the floating preview's window. */
export function setFloatingPreviewWindowPredicate(
  predicate: ((window: MainWindowFocusCandidate) => boolean) | null,
): void {
  floatingPreviewWindowPredicate = predicate;
}

export function isFloatingPreviewWindow(window: MainWindowFocusCandidate | null | undefined): boolean {
  return Boolean(window && !window.isDestroyed() && floatingPreviewWindowPredicate?.(window));
}

/** The focused window as a command or attention target: null when it is the floating preview. */
export function withoutFloatingPreview<T extends MainWindowFocusCandidate>(window: T | null | undefined): T | null {
  return window && !isFloatingPreviewWindow(window) ? window : null;
}

/** True while a window other than the floating preview has focus (task notifications use this). */
export function isAnyAttentionWindowFocused(
  windows: readonly (MainWindowFocusCandidate & { isFocused(): boolean })[],
): boolean {
  return windows.some(
    (window) => !window.isDestroyed() && window.isFocused() && !isFloatingPreviewWindow(window),
  );
}

/**
 * The window for a desktop command that came without a sender window (application menu,
 * accelerator): the focused window, else the main command window, else any window. When the
 * floating preview has focus, a close command closes the preview itself and every other command
 * acts as if no window had focus.
 */
export function pickSenderlessCommandWindow<T extends MainWindowFocusCandidate>(input: {
  focused: T | null;
  closesFocusedWindow: boolean;
  mainCommandWindow: () => T | null;
  allWindows: () => readonly T[];
}): T | null {
  const live = input.focused && !input.focused.isDestroyed() ? input.focused : null;
  if (live && input.closesFocusedWindow && isFloatingPreviewWindow(live)) return live;
  return (
    withoutFloatingPreview(live) ??
    withoutFloatingPreview(input.mainCommandWindow()) ??
    input.allWindows().find((window) => !window.isDestroyed() && !isFloatingPreviewWindow(window)) ??
    null
  );
}
