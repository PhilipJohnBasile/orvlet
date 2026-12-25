// View ▸ Split View (specs/desktop-windows.md, section 1). The submenu template is pure; the
// enabled state comes from each main window's renderer and follows the focused window.
import type { MenuItemConstructorOptions } from "electron";
import {
  DesktopWindowChannels,
  EMPTY_SPLIT_VIEW_MENU_STATE,
  desktopMenuMessageIds,
  splitViewMenuStateSchema,
  type DesktopMenuMessageId,
  type ShortcutCommandId,
  type SplitViewMenuState,
  type SplitViewShortcutCommandId,
} from "@orvlet/shared";

type Item = MenuItemConstructorOptions;

export const SPLIT_VIEW_MENU_ITEM_IDS: Readonly<Record<SplitViewShortcutCommandId, string>> = {
  splitNewSessionRight: "split-view:new-right",
  splitNewSessionBelow: "split-view:new-below",
  focusNextSplitPane: "split-view:focus-next",
  focusPreviousSplitPane: "split-view:focus-previous",
  moveSplitPaneLeft: "split-view:move-left",
  moveSplitPaneRight: "split-view:move-right",
  moveSplitPaneUp: "split-view:move-up",
  moveSplitPaneDown: "split-view:move-down",
  toggleSplitPaneMaximized: "split-view:toggle-maximized",
  closeSplitPane: "split-view:close",
};

const COMMAND_STATE_KEYS: Readonly<Record<SplitViewShortcutCommandId, keyof SplitViewMenuState>> = {
  splitNewSessionRight: "canSplit",
  splitNewSessionBelow: "canSplit",
  focusNextSplitPane: "canFocusOther",
  focusPreviousSplitPane: "canFocusOther",
  moveSplitPaneLeft: "canMoveLeft",
  moveSplitPaneRight: "canMoveRight",
  moveSplitPaneUp: "canMoveUp",
  moveSplitPaneDown: "canMoveDown",
  toggleSplitPaneMaximized: "canToggleMaximized",
  closeSplitPane: "canClose",
};

const LABELS: Readonly<Record<SplitViewShortcutCommandId, DesktopMenuMessageId>> = {
  splitNewSessionRight: desktopMenuMessageIds.viewSplitNewRight,
  splitNewSessionBelow: desktopMenuMessageIds.viewSplitNewBelow,
  focusNextSplitPane: desktopMenuMessageIds.viewSplitFocusNext,
  focusPreviousSplitPane: desktopMenuMessageIds.viewSplitFocusPrevious,
  moveSplitPaneLeft: desktopMenuMessageIds.viewSplitMoveLeft,
  moveSplitPaneRight: desktopMenuMessageIds.viewSplitMoveRight,
  moveSplitPaneUp: desktopMenuMessageIds.viewSplitMoveUp,
  moveSplitPaneDown: desktopMenuMessageIds.viewSplitMoveDown,
  toggleSplitPaneMaximized: desktopMenuMessageIds.viewSplitToggleMaximized,
  closeSplitPane: desktopMenuMessageIds.viewSplitClose,
};

const SUBMENU_LAYOUT: readonly (SplitViewShortcutCommandId | "separator")[] = [
  "splitNewSessionRight",
  "splitNewSessionBelow",
  "separator",
  "focusNextSplitPane",
  "focusPreviousSplitPane",
  "separator",
  "moveSplitPaneLeft",
  "moveSplitPaneRight",
  "moveSplitPaneUp",
  "moveSplitPaneDown",
  "separator",
  "toggleSplitPaneMaximized",
  "closeSplitPane",
];

/** View ▸ Split View. `windowShortcutItem` resolves the user's binding or the macOS default. */
export function buildSplitViewSubmenu(input: {
  label: (id: DesktopMenuMessageId) => string;
  windowShortcutItem: (
    labelId: DesktopMenuMessageId,
    commandId: ShortcutCommandId,
    fallbackAccelerator: string | undefined,
  ) => Item;
  /** The macOS menu default of a command (undefined elsewhere or when overridden or taken). */
  macosMenuDefault: (commandId: ShortcutCommandId) => string | undefined;
  state: SplitViewMenuState;
}): Item {
  return {
    label: input.label(desktopMenuMessageIds.viewSplitView),
    submenu: SUBMENU_LAYOUT.map((entry): Item => {
      if (entry === "separator") return { type: "separator" };
      return {
        ...input.windowShortcutItem(LABELS[entry], entry, input.macosMenuDefault(entry)),
        id: SPLIT_VIEW_MENU_ITEM_IDS[entry],
        enabled: input.state[COMMAND_STATE_KEYS[entry]],
      };
    }),
  };
}

interface MenuLike {
  getMenuItemById(id: string): { enabled: boolean } | null;
}

/** Applies the state to an existing menu's Split View items (no rebuild needed). */
export function applySplitViewMenuState(menu: MenuLike | null, state: SplitViewMenuState): void {
  if (!menu) return;
  for (const [commandId, itemId] of Object.entries(SPLIT_VIEW_MENU_ITEM_IDS) as [
    SplitViewShortcutCommandId,
    string,
  ][]) {
    const item = menu.getMenuItemById(itemId);
    if (item) item.enabled = state[COMMAND_STATE_KEYS[commandId]];
  }
}

// Per-window state reported by main windows' renderers (keyed by webContents id).
const splitViewStateByWebContentsId = new Map<number, SplitViewMenuState>();

export function getSplitViewMenuStateForWebContents(webContentsId: number | null | undefined) {
  return webContentsId == null
    ? EMPTY_SPLIT_VIEW_MENU_STATE
    : (splitViewStateByWebContentsId.get(webContentsId) ?? EMPTY_SPLIT_VIEW_MENU_STATE);
}

interface SplitViewMenuWindow {
  webContents: { id: number; once(event: "destroyed", listener: () => void): unknown };
}

/**
 * Registers the renderer → Main state channel. `isMainWindow` rejects task windows and panels;
 * `applyToFocusedWindow` re-applies the focused window's state to the application menu.
 */
export function registerSplitViewMenuState(deps: {
  ipcMain: {
    on(channel: string, listener: (event: { sender: { id: number } }, payload: unknown) => void): unknown;
  };
  fromWebContentsId: (webContentsId: number) => SplitViewMenuWindow | null;
  isMainWindow: (webContentsId: number) => boolean;
  applyToFocusedWindow: () => void;
  logger: { warn: (...args: unknown[]) => void };
}): void {
  deps.ipcMain.on(DesktopWindowChannels.SyncSplitViewMenuState, (event, payload) => {
    const result = splitViewMenuStateSchema.safeParse(payload);
    if (!result.success) {
      deps.logger.warn("[split-view] invalid menu state payload");
      return;
    }
    const webContentsId = event.sender.id;
    if (!deps.isMainWindow(webContentsId)) return;
    if (!splitViewStateByWebContentsId.has(webContentsId)) {
      deps.fromWebContentsId(webContentsId)?.webContents.once("destroyed", () => {
        splitViewStateByWebContentsId.delete(webContentsId);
      });
    }
    splitViewStateByWebContentsId.set(webContentsId, result.data);
    deps.applyToFocusedWindow();
  });
}
