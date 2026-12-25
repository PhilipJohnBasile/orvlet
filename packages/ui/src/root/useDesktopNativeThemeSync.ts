import { useEffect } from "react";
import type { DesktopTitleBarTheme, IPlatformService } from "@orvlet/shared";
import { logger } from "@/logger.js";
import { resolveBinaryTheme, type Theme } from "@/useTheme.js";

export function resolveNativeTitleBarTheme(theme: Theme): DesktopTitleBarTheme {
  // Electron nativeTheme and AppKit NSAppearance only support light, dark, and system;
  // Dim uses dark native chrome while Orvlet's `.theme-orvlet-dim` / `data-theme-appearance="dim"`
  // tokens style the UI surface.
  return theme === "system" ? "system" : resolveBinaryTheme(theme);
}

export function shouldSyncDesktopNativeTheme({
  enabled,
  isDesktop,
  isMacDesktop,
  supportsNativeThemeSync,
}: {
  enabled: boolean;
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  supportsNativeThemeSync?: boolean;
}): boolean {
  if (!enabled) {
    return false;
  }
  const canSyncNativeTheme = supportsNativeThemeSync ?? Boolean(isDesktop || isMacDesktop);
  return Boolean(canSyncNativeTheme);
}

export function useDesktopNativeThemeSync({
  enabled,
  isDesktop,
  isMacDesktop,
  supportsNativeThemeSync,
  platform,
  theme,
}: {
  enabled: boolean;
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  supportsNativeThemeSync?: boolean;
  platform: IPlatformService;
  theme: Theme;
}) {
  const canSyncNativeTheme = shouldSyncDesktopNativeTheme({
    enabled,
    isDesktop,
    isMacDesktop,
    supportsNativeThemeSync,
  });

  useEffect(() => {
    if (!canSyncNativeTheme || typeof platform.setTitleBarTheme !== "function") {
      return;
    }

    let disposed = false;
    const titleBarTheme = resolveNativeTitleBarTheme(theme);

    // Native window appearance affects macOS vibrancy; defer syncing until the workbench enters
    // the main surface (gated by `enabled` / `hasEnteredNativeThemeSyncSurface`) so startup frames
    // are not repainted prematurely.
    platform.setTitleBarTheme(titleBarTheme).catch((error) => {
      if (disposed) {
        return;
      }
      logger.error("[Root] Failed to synchronize the title-bar theme", { titleBarTheme, error });
    });

    return () => {
      disposed = true;
    };
  }, [canSyncNativeTheme, platform, theme]);
}
