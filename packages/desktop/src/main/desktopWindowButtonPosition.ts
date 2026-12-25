import type { BrowserWindow, Point } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { resolveDesktopZoomFactorForLevel } from "./desktopZoom.js";

export const MACOS_TRAFFIC_LIGHT_BASE_POSITION = { x: 22, y: 23 } as const;
const MACOS_TRAFFIC_LIGHT_BASE_LEFT_PADDING_PX = 96;
const MACOS_TRAFFIC_LIGHT_POSITION_MOVEMENT_GAIN = 1.5;
const MACOS_TRAFFIC_LIGHT_MIN_POSITION_PX = 4;

function resolveMacOSWindowButtonPositionForZoomLevel(zoomLevel: number): Point {
  const zoomFactor = resolveDesktopZoomFactorForLevel(zoomLevel);
  const resolveVerticalPosition = (base: number) =>
    Math.max(
      MACOS_TRAFFIC_LIGHT_MIN_POSITION_PX,
      Math.round(base + (base * zoomFactor - base) * MACOS_TRAFFIC_LIGHT_POSITION_MOVEMENT_GAIN),
    );
  return {
    x: MACOS_TRAFFIC_LIGHT_BASE_POSITION.x,
    y: resolveVerticalPosition(MACOS_TRAFFIC_LIGHT_BASE_POSITION.y),
  };
}

function resolveMacOSWindowControlsOverlayMetricsForZoomLevel(zoomLevel: number) {
  const zoomFactor = resolveDesktopZoomFactorForLevel(zoomLevel);
  const buttonPosition = resolveMacOSWindowButtonPositionForZoomLevel(zoomLevel);
  return {
    buttonPosition,
    metrics: {
      leftPaddingPx: Math.round(MACOS_TRAFFIC_LIGHT_BASE_LEFT_PADDING_PX / zoomFactor),
    },
  };
}

export function syncWindowControlsOverlayForZoomLevel(
  targetWindow: BrowserWindow | null | undefined,
  zoomLevel: number,
) {
  if (!targetWindow || targetWindow.isDestroyed()) {
    return;
  }

  const { buttonPosition, metrics } =
    resolveMacOSWindowControlsOverlayMetricsForZoomLevel(zoomLevel);
  // Zooming the page changes the renderer's visual size for the top bar, but macOS's native traffic lights do not shrink with the page.
  // On each zoom change, adjust the native button's vertical position by the same zoom factor; the vertical position keeps the system's initial value, avoiding repeated compensation together with the fixed width safe zone.
  // The traffic lights themselves do not change width with page zoom, so the renderer's CSS padding is compensated inversely by the zoom factor.
  // Traffic lights exist only on macOS; the unpackaged Linux test runtime has none to move.
  if (process.platform === "darwin") targetWindow.setWindowButtonPosition(buttonPosition);
  targetWindow.webContents.send(PlatformChannels.WindowControlsOverlayChanged, metrics);
}
