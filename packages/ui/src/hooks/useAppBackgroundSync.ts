// Applies the stored custom background image (row 2433) after settings arrive: reads the local
// file through the Local Host, samples its extremes, then draws it at the contrast-safe opacity.
import { useEffect, useMemo } from "react";
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  BACKGROUND_IMAGE_MAX_BYTES,
  applyAppBackground,
  backgroundThemeColors,
  bytesFromBase64,
  clearAppBackground,
  imageBlob,
  imageMimeTypeFromPath,
  resolveBackgroundOpacityForTheme,
  sampleBackgroundImage,
  type SampledBackgroundImage,
} from "@/lib/appBackground.js";
import { currentThemeAppearance } from "@/lib/colorThemes.js";
import { logger } from "@/logger.js";

export function useAppBackgroundSync(): void {
  const { settings } = useSettings();
  const files = useOptionalBaseWorkspaceServices()?.fileService ?? null;
  const preferences = useMemo(
    () =>
      normalizeAppearancePreferences(
        settings?.appearancePreferences ?? DEFAULT_APPEARANCE_PREFERENCES,
      ),
    [settings?.appearancePreferences],
  );
  const background = preferences.backgroundImage;
  const path = background?.path;
  const requestedOpacity = background?.opacity;

  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    if (!path || !files) {
      clearAppBackground(root);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    let sample: SampledBackgroundImage | null = null;

    const paint = () => {
      if (cancelled || !sample || !objectUrl) return;
      const colors = backgroundThemeColors(preferences, currentThemeAppearance(root));
      const resolved = resolveBackgroundOpacityForTheme(
        { path, opacity: requestedOpacity ?? 0.25 },
        sample,
        colors,
      );
      applyAppBackground(root, objectUrl, resolved.opacity);
    };

    void (async () => {
      try {
        const mimeType = imageMimeTypeFromPath(path);
        if (!mimeType) throw new Error("The image format is not supported.");
        const preview = await files.readBinaryPreview({
          path,
          maxBytes: BACKGROUND_IMAGE_MAX_BYTES,
        });
        const bytes = bytesFromBase64(preview.dataBase64);
        const sampled = await sampleBackgroundImage(bytes, mimeType);
        if (cancelled) return;
        sample = sampled;
        objectUrl = URL.createObjectURL(imageBlob(bytes, mimeType));
        paint();
      } catch (error) {
        logger.warn("[appearance] could not draw the background image", error);
        clearAppBackground(root);
      }
    })();

    // Light/dark switches change the text and surface colors, so the clamp is recomputed.
    const observer =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => paint())
        : null;
    observer?.observe(root, { attributes: true, attributeFilter: ["class"] });

    return () => {
      cancelled = true;
      observer?.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      clearAppBackground(root);
    };
  }, [path, requestedOpacity, files, preferences]);
}
