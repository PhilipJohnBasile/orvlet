import { BrowserWindow, Menu, Tray, globalShortcut, nativeImage, screen } from "electron";
import { COMPUTER_USE_STOP_ACCELERATOR, COMPUTER_USE_STOP_SHORTCUT_LABEL } from "@orvlet/shared";
import type { ComputerUseIndicator } from "./computerUseController.js";

/**
 * Shows that the agent is controlling the Mac (specs/computer-use.md): a menu-bar item with a Stop
 * command, a click-through pill at the top of the screen, and the global stop shortcut, which is
 * registered only while the indicator is visible.
 */
export function createComputerUseIndicator(options: {
  onStop(): void;
  logger: { warn(message: string): void };
}): ComputerUseIndicator {
  let tray: Tray | null = null;
  let pill: BrowserWindow | null = null;
  let shortcutRegistered = false;
  let currentApp = "";

  const escapeHtml = (text: string): string =>
    text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

  const pillHtml = (appName: string): string =>
    `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{margin:0;background:transparent;overflow:hidden;font:13px -apple-system,BlinkMacSystemFont,sans-serif;-webkit-user-select:none;cursor:default}
.pill{margin:4px auto;display:flex;align-items:center;gap:8px;width:max-content;max-width:calc(100vw - 16px);padding:6px 14px;border-radius:999px;background:rgba(28,28,30,.88);color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.3)}
.dot{width:8px;height:8px;border-radius:50%;background:#ff9f0a;flex:none}
.name{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.key{opacity:.75;white-space:nowrap}
</style></head><body><div class="pill"><span class="dot"></span><span class="name">Orvlet is using ${escapeHtml(appName)}</span><span class="key">${escapeHtml(COMPUTER_USE_STOP_SHORTCUT_LABEL)} to stop</span></div></body></html>`)}`;

  const updateTray = (): void => {
    if (!tray) return;
    tray.setTitle(" Computer Use", { fontType: "monospacedDigit" });
    tray.setToolTip(`Orvlet is using ${currentApp}`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `Orvlet is using ${currentApp}`, enabled: false },
        { type: "separator" },
        { label: `Stop Computer Use (${COMPUTER_USE_STOP_SHORTCUT_LABEL})`, click: () => options.onStop() },
      ]),
    );
  };

  const showPill = (): void => {
    const display = screen.getPrimaryDisplay();
    const width = 520;
    const height = 40;
    const bounds = {
      x: Math.round(display.workArea.x + (display.workArea.width - width) / 2),
      y: display.workArea.y + 6,
      width,
      height,
    };
    if (!pill || pill.isDestroyed()) {
      pill = new BrowserWindow({
        ...bounds,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        show: false,
        alwaysOnTop: true,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
      });
      pill.setAlwaysOnTop(true, "screen-saver");
      // skipTransformProcessType: without it Electron briefly turns Orvlet into a background process,
      // which deactivates Orvlet and hands the front to another app (row 1389 real-app run).
      pill.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      // Click-through: the pill must never take a click meant for the controlled app.
      pill.setIgnoreMouseEvents(true);
      pill.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      pill.webContents.on("will-navigate", (event) => event.preventDefault());
    } else {
      pill.setBounds(bounds);
    }
    void pill.loadURL(pillHtml(currentApp)).then(
      () => {
        if (pill && !pill.isDestroyed()) pill.showInactive();
      },
      (error: unknown) => options.logger.warn(`[computer-use] indicator failed: ${String(error)}`),
    );
  };

  return {
    show(appName) {
      const changed = appName !== currentApp || !tray;
      currentApp = appName;
      if (!shortcutRegistered) {
        try {
          shortcutRegistered = globalShortcut.register(COMPUTER_USE_STOP_ACCELERATOR, () => options.onStop());
          if (!shortcutRegistered) options.logger.warn("[computer-use] the stop shortcut is taken by another app");
        } catch (error) {
          options.logger.warn(`[computer-use] could not register the stop shortcut: ${String(error)}`);
        }
      }
      if (!tray) {
        try {
          tray = new Tray(nativeImage.createEmpty());
        } catch (error) {
          options.logger.warn(`[computer-use] could not create the menu-bar item: ${String(error)}`);
        }
      }
      if (changed) {
        updateTray();
        showPill();
      }
    },
    hide() {
      if (shortcutRegistered) {
        globalShortcut.unregister(COMPUTER_USE_STOP_ACCELERATOR);
        shortcutRegistered = false;
      }
      tray?.destroy();
      tray = null;
      if (pill && !pill.isDestroyed()) pill.destroy();
      pill = null;
      currentApp = "";
    },
  };
}
