import { useEffect, useRef, useState } from "react";
import type { DesktopWindowChromeState, IPlatformService } from "@orvlet/shared";
import { logger } from "@/logger.js";

const MACOS_WINDOW_CONTROLS_DEFAULT_LEFT_PADDING_PX = 96;

function readFinitePositivePx(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function resolveInitialWindowControlsLeftPaddingPx({
  isDesktop,
  isMacDesktop,
  platform,
}: {
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  platform: IPlatformService;
}) {
  const metrics = platform.getWindowControlsOverlayMetrics?.();
  return isDesktop && isMacDesktop
    ? (readFinitePositivePx(metrics?.leftPaddingPx) ??
        MACOS_WINDOW_CONTROLS_DEFAULT_LEFT_PADDING_PX)
    : MACOS_WINDOW_CONTROLS_DEFAULT_LEFT_PADDING_PX;
}

export function useAppChromeState({
  isDesktop,
  isMacDesktop,
  platform,
}: {
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  platform: IPlatformService;
}) {
  const [isMacFullscreen, setIsMacFullscreen] = useState(false);
  const [desktopWindowChromeState, setDesktopWindowChromeState] =
    useState<DesktopWindowChromeState | null>(null);
  const [macWindowControlsLeftPaddingPx, setMacWindowControlsLeftPaddingPx] = useState(() =>
    resolveInitialWindowControlsLeftPaddingPx({ isDesktop, isMacDesktop, platform }),
  );
  const sidebarContainerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isMacDesktop) {
      setIsMacFullscreen(false);
      setMacWindowControlsLeftPaddingPx(MACOS_WINDOW_CONTROLS_DEFAULT_LEFT_PADDING_PX);
      return;
    }

    // On macOS, after entering full screen, the red/green lights respond to the top-left corner layout.
    // The top floating layer keeps the window's pl-24, which makes the left-side safe area too large, so visually it looks like the three buttons have "disappeared".
    // The full-screen window state is subscribed here; this only applies to macOS full-screen scaling and does not affect normal window mode.
    return platform.onWindowFullscreenChanged((fullscreen) => {
      setIsMacFullscreen(fullscreen);
    });
  }, [isMacDesktop, platform]);

  useEffect(() => {
    // The macOS version selects the panel corner radius; Web does not read the native state.
    if (!isDesktop || !platform.getDesktopWindowChromeState) {
      setDesktopWindowChromeState(null);
      return;
    }

    let disposed = false;
    let eventRevision = 0;
    const dispose = platform.onDesktopWindowChromeStateChanged?.((state) => {
      eventRevision += 1;
      setDesktopWindowChromeState(state);
    });
    const requestRevision = eventRevision;

    // Listening only for maximize/unmaximize will miss the initial state "the window has been maximized when the application is launched".
    // Subscribe first, then initiate, and use revision to prevent slow query results from overwriting up-to-date window events.
    void platform.getDesktopWindowChromeState().then(
      (state) => {
        if (!disposed && eventRevision === requestRevision) setDesktopWindowChromeState(state);
      },
      (error) => logger.warn("[app-chrome] Sync desktop window appearance failure", { error }),
    );

    return () => {
      disposed = true;
      dispose?.();
    };
  }, [isDesktop, platform]);

  useEffect(() => {
    if (!isDesktop || !isMacDesktop || !platform.onWindowControlsOverlayChanged) {
      setMacWindowControlsLeftPaddingPx(MACOS_WINDOW_CONTROLS_DEFAULT_LEFT_PADDING_PX);
      return;
    }

    // After the page is shrunk, the native traffic lights do not shrink along with the renderer zoom,
    // so the left safe zone follows the metrics Main reports.
    return platform.onWindowControlsOverlayChanged((metrics) => {
      const leftPaddingPx = readFinitePositivePx(metrics.leftPaddingPx);
      logger.debug("[app-chrome] Get the original window control zone geometry changes", {
        leftPaddingPx,
      });
      if (leftPaddingPx !== null) {
        setMacWindowControlsLeftPaddingPx(leftPaddingPx);
      }
    });
  }, [isDesktop, isMacDesktop, platform]);

  return {
    isMacFullscreen,
    desktopWindowChromeState,
    macWindowControlsLeftPaddingPx,
    sidebarContainerRef,
  };
}
