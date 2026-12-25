// Teach mode overlay window (specs/computer-use.md, "Teach mode"): borderless, transparent,
// click-through and never focused; draws the static page from teachOverlay.ts.
import { BrowserWindow, screen } from "electron";
import { placeTeachCallout, renderTeachOverlayHtml, type TeachRect } from "./teachOverlay.js";

export function createTeachOverlay(): { show(highlight: { rect: TeachRect; text: string; seconds: number }): void; hide(): void } {
  let window: BrowserWindow | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  const hide = () => {
    clearTimeout(hideTimer);
    hideTimer = undefined;
    if (window && !window.isDestroyed()) window.destroy();
    window = null;
  };

  return {
    show({ rect, text, seconds }) {
      hide();
      const display = screen.getDisplayMatching({
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      });
      const layout = placeTeachCallout(rect, display.workArea);
      window = new BrowserWindow({
        ...layout.window,
        frame: false,
        transparent: true,
        hasShadow: false,
        resizable: false,
        movable: false,
        focusable: false,
        skipTaskbar: true,
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
      });
      window.setIgnoreMouseEvents(true);
      window.setAlwaysOnTop(true, "screen-saver");
      // skipTransformProcessType keeps Orvlet from deactivating while the overlay shows (row 1389).
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      const current = window;
      void current
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(renderTeachOverlayHtml(layout, text))}`)
        .then(() => {
          if (!current.isDestroyed()) current.showInactive();
        })
        .catch(() => hide());
      hideTimer = setTimeout(hide, Math.min(60, Math.max(2, seconds)) * 1000);
    },
    hide,
  };
}
