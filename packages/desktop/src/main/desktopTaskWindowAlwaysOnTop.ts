// Always on top for popped-out task windows (specs/desktop-windows.md, "Always on top").
// The state belongs to one task window; Main applies it to the native window and records it in the
// window's restore descriptor. Changing it never shows, focuses or raises a window.

/** The native window surface this module needs (a BrowserWindow in the app, a fake in tests). */
export interface AlwaysOnTopWindow {
  isDestroyed(): boolean;
  isAlwaysOnTop(): boolean;
  setAlwaysOnTop(flag: boolean, level?: "floating"): void;
}

/** The "floating" level keeps the window above normal app windows without covering menus or the Dock. */
export const TASK_WINDOW_ALWAYS_ON_TOP_LEVEL = "floating" as const;
export const TASK_WINDOW_ALWAYS_ON_TOP_MENU_ID = "orvlet-task-window-always-on-top";
export const TASK_WINDOW_ALWAYS_ON_TOP_SHORTCUT_ID = "toggleTaskWindowAlwaysOnTop";
export const TASK_WINDOW_ALWAYS_ON_TOP_DEFAULT_ACCELERATOR = "CmdOrCtrl+Alt+T";

/** Applies the flag; returns the state the window reports afterwards (false for a destroyed window). */
export function applyTaskWindowAlwaysOnTop(win: AlwaysOnTopWindow, value: boolean): boolean {
  if (win.isDestroyed()) return false;
  if (value) win.setAlwaysOnTop(true, TASK_WINDOW_ALWAYS_ON_TOP_LEVEL);
  else win.setAlwaysOnTop(false);
  return win.isAlwaysOnTop();
}

/** Window ▸ Always on Top: a checkbox bound to the focused window's state when the menu is built. */
export function buildTaskWindowAlwaysOnTopMenuItem(input: {
  label: string;
  resolveAccelerator: (commandId: string, fallback: string) => string | undefined;
  state: { enabled: boolean; checked: boolean } | undefined;
  toggle: (focusedWindow: unknown) => void;
}) {
  return {
    id: TASK_WINDOW_ALWAYS_ON_TOP_MENU_ID,
    label: input.label,
    type: "checkbox" as const,
    accelerator: input.resolveAccelerator(TASK_WINDOW_ALWAYS_ON_TOP_SHORTCUT_ID, TASK_WINDOW_ALWAYS_ON_TOP_DEFAULT_ACCELERATOR),
    enabled: input.state?.enabled === true,
    checked: input.state?.checked === true,
    click: (_item: unknown, focusedWindow: unknown) => input.toggle(focusedWindow),
  };
}

/** The Window menu item state for the focused window: enabled only for a task window. */
export function taskWindowAlwaysOnTopMenuState(input: {
  focusedIsTaskWindow: boolean;
  focusedAlwaysOnTop: boolean;
}): { enabled: boolean; checked: boolean } {
  return input.focusedIsTaskWindow
    ? { enabled: true, checked: input.focusedAlwaysOnTop }
    : { enabled: false, checked: false };
}
