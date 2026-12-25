import { useEffect, useState, useCallback } from "react";
import {
  getSafeLocalStorage,
  readSafeLocalStorage,
  writeSafeLocalStorage,
} from "@/lib/browserEnvironment.js";
import { refreshBootThemeRecord } from "@/lib/bootTheme.js";
import { syncThemeStageBackdrop } from "@/lib/themeBackdrops.js";

export type Theme = "light" | "dim" | "dark" | "orvlet-light" | "orvlet-dim" | "orvlet-dark" | "system";
export type ResolvedTheme = "light" | "dim" | "dark";

const STORAGE_KEY = "orvlet-theme";
export const PREFER_DIM_FOR_SYSTEM_DARK_STORAGE_KEY = "orvlet-prefer-dim-for-system-dark";

/**
 * With no explicit choice the app follows the system appearance (prefers-color-scheme). An explicit
 * choice is kept in localStorage (read before first paint) and in settings (`themePreference`).
 */
export const DEFAULT_THEME_PREFERENCE: Theme = "system";
export const DEFAULT_PREFER_DIM_FOR_SYSTEM_DARK = false;

/** A stored preference that the settings file may hold; anything else is ignored. */
export type ThemePreferenceSetting = "system" | "orvlet-light" | "orvlet-dim" | "orvlet-dark";

export interface ResolveThemeOptions {
  preferDimForSystemDark?: boolean;
  systemPrefersDark?: boolean;
}

export function normalizeSettingsThemePreference(value: unknown): ThemePreferenceSetting | null {
  return value === "system" || value === "orvlet-light" || value === "orvlet-dim" || value === "orvlet-dark"
    ? value
    : null;
}

export function normalizeSettingsPreferDimForSystemDark(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

export function readStoredPreferDimForSystemDark(): boolean {
  return readSafeLocalStorage(PREFER_DIM_FOR_SYSTEM_DARK_STORAGE_KEY) === "true";
}

export function hasStoredPreferDimForSystemDark(): boolean {
  const raw = readSafeLocalStorage(PREFER_DIM_FOR_SYSTEM_DARK_STORAGE_KEY);
  return raw === "true" || raw === "false";
}

export function writeStoredPreferDimForSystemDark(enabled: boolean): void {
  writeSafeLocalStorage(PREFER_DIM_FOR_SYSTEM_DARK_STORAGE_KEY, enabled ? "true" : "false");
}

const BROWSER_THEME_SURFACE_ATTRIBUTE = "data-orvlet-browser-theme-surface";

function getSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function resolveTheme(theme: Theme, options?: ResolveThemeOptions): ResolvedTheme {
  if (theme === "system") {
    const prefersDark = options?.systemPrefersDark ?? getSystemPrefersDark();
    if (!prefersDark) return "light";
    const preferDim = options?.preferDimForSystemDark ?? readStoredPreferDimForSystemDark();
    return preferDim ? "dim" : "dark";
  }
  if (theme === "dim" || theme === "orvlet-dim") return "dim";
  return theme === "dark" || theme === "orvlet-dark" ? "dark" : "light";
}

/** True for dark-polarity appearances (`dim` and `dark`), false for `light`. */
export function isDarkSurfaceTheme(resolved: ResolvedTheme): boolean {
  return resolved !== "light";
}

/** Maps a Theme to binary `"light" | "dark"` polarity for native chrome and third-party surfaces. */
export function resolveBinaryTheme(theme: Theme, options?: ResolveThemeOptions): "light" | "dark" {
  return isDarkSurfaceTheme(resolveTheme(theme, options)) ? "dark" : "light";
}

export function normalizeThemePreference(theme: Theme): Theme {
  if (theme === "dark") return "orvlet-dark";
  if (theme === "dim") return "orvlet-dim";
  if (theme === "light") return "orvlet-light";
  return theme;
}

function setThemeMetaContent(name: "theme-color" | "color-scheme", content: string) {
  let meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = name;
    document.head.append(meta);
  }
  meta.content = content;
}

function syncBrowserThemeSurface(resolved: ResolvedTheme) {
  const root = document.documentElement;
  if (
    typeof root.hasAttribute !== "function" ||
    !root.hasAttribute(BROWSER_THEME_SURFACE_ATTRIBUTE)
  ) {
    return;
  }

  const colorScheme = isDarkSurfaceTheme(resolved) ? "dark" : "light";
  // For Electron vibrancy, keep the root background transparent, but an ordinary browser needs it from the document root and the standard meta tag
  // Set the page theme. Just toggling React's dark class would leave the browser toolbar, native controls and overscroll on the old theme.
  root.setAttribute(BROWSER_THEME_SURFACE_ATTRIBUTE, resolved);
  root.style.colorScheme = colorScheme;
  setThemeMetaContent("color-scheme", colorScheme);

  const background = getComputedStyle(root).getPropertyValue("--color-background").trim();
  if (background) {
    setThemeMetaContent("theme-color", background);
  }
}

export function applyTheme(theme: Theme, options?: ResolveThemeOptions) {
  const resolved = resolveTheme(theme, options);
  const appliedTheme =
    theme === "system"
      ? resolved === "dim"
        ? "orvlet-dim"
        : resolved === "dark"
          ? "orvlet-dark"
          : "orvlet-light"
      : normalizeThemePreference(theme);
  document.documentElement.classList.toggle("dark", isDarkSurfaceTheme(resolved));
  document.documentElement.classList.toggle("theme-orvlet-light", appliedTheme === "orvlet-light");
  document.documentElement.classList.toggle("theme-orvlet-dim", appliedTheme === "orvlet-dim");
  document.documentElement.classList.toggle("theme-orvlet-dark", appliedTheme === "orvlet-dark");
  document.documentElement.setAttribute("data-theme-appearance", resolved);
  syncThemeStageBackdrop(
    document.documentElement,
    document.documentElement.getAttribute("data-color-theme"),
    resolved,
  );
  syncBrowserThemeSurface(resolved);
  // Keep the pre-paint boot record current so the next launch shows this theme on frame one.
  refreshBootThemeRecord(document.documentElement, safeLocalStorage());
}

function safeLocalStorage() {
  return getSafeLocalStorage();
}

/** The stored theme preference for the boot path, or null when none is stored. */
export function readStoredThemePreference(): Theme | null {
  try {
    return normalizeStoredTheme(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

function isTheme(value: string | null): value is Theme {
  return (
    value === "light" ||
    value === "dim" ||
    value === "dark" ||
    value === "orvlet-light" ||
    value === "orvlet-dim" ||
    value === "orvlet-dark" ||
    value === "system"
  );
}

/** An unrecognised stored value falls back to the default theme. */
function normalizeStoredTheme(value: string | null): Theme | null {
  return value !== null && isTheme(value) ? normalizeThemePreference(value) : null;
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(() => {
    const saved = localStorage.getItem(STORAGE_KEY);
    // System is the default theme, so the store and this hook start from the same value.
    return normalizeStoredTheme(saved) ?? DEFAULT_THEME_PREFERENCE;
  });
  const [preferDimForSystemDark, setPreferDimForSystemDarkState] = useState<boolean>(() =>
    readStoredPreferDimForSystemDark(),
  );

  const setTheme = useCallback(
    (t: Theme) => {
      const normalizedTheme = normalizeThemePreference(t);
      localStorage.setItem(STORAGE_KEY, normalizedTheme);
      setThemeState(normalizedTheme);
      applyTheme(normalizedTheme, { preferDimForSystemDark });
    },
    [preferDimForSystemDark],
  );

  const setPreferDimForSystemDark = useCallback(
    (enabled: boolean) => {
      const normalized = enabled === true;
      writeStoredPreferDimForSystemDark(normalized);
      setPreferDimForSystemDarkState(normalized);
      applyTheme(theme, { preferDimForSystemDark: normalized });
    },
    [theme],
  );

  // Initialization + monitoring system preference changes
  useEffect(() => {
    applyTheme(theme, { preferDimForSystemDark });

    if (theme !== "system") return;

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = () => applyTheme("system", { preferDimForSystemDark });
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, [theme, preferDimForSystemDark]);

  return { theme, setTheme, preferDimForSystemDark, setPreferDimForSystemDark } as const;
}
