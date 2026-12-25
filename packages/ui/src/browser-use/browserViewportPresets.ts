import {
  BROWSER_VIEWPORT_LIMITS,
  type BrowserViewportSize,
} from "@orvlet/shared";

export interface BrowserViewportPreset {
  id: "mobile" | "tablet" | "desktop";
  label: string;
  width: number;
  height: number;
}

export const BROWSER_VIEWPORT_PRESETS: readonly BrowserViewportPreset[] = [
  { id: "mobile", label: "Mobile", width: 390, height: 844 },
  { id: "tablet", label: "Tablet", width: 768, height: 1024 },
  { id: "desktop", label: "Desktop", width: 1280, height: 800 },
] as const;

export function detectActiveViewportPreset(
  size: BrowserViewportSize,
): BrowserViewportPreset["id"] | null {
  for (const preset of BROWSER_VIEWPORT_PRESETS) {
    const matchesPortrait = size.width === preset.width && size.height === preset.height;
    const matchesLandscape = size.width === preset.height && size.height === preset.width;
    if (matchesPortrait || matchesLandscape) {
      return preset.id;
    }
  }
  return null;
}

export function rotateViewportSize(size: BrowserViewportSize): BrowserViewportSize {
  const width = Math.min(
    BROWSER_VIEWPORT_LIMITS.maxWidth,
    Math.max(BROWSER_VIEWPORT_LIMITS.minWidth, size.height),
  );
  const height = Math.min(
    BROWSER_VIEWPORT_LIMITS.maxHeight,
    Math.max(BROWSER_VIEWPORT_LIMITS.minHeight, size.width),
  );
  return { width, height };
}
