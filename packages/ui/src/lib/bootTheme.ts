// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The boot theme record: a snapshot of the applied theme (classes, color variables, root
// attributes) kept in localStorage so the very first painted frame already uses the current
// theme instead of flashing the default one while React mounts. Writers refresh it whenever
// the theme or appearance preferences are applied; the inline script in the renderer's
// index.html and applyBootTheme (lib/appearancePreferences.ts) apply it before first paint.

export const BOOT_THEME_STORAGE_KEY = "orvlet-boot-theme";

export interface BootThemeRecord {
  dark: boolean;
  /** "theme-orvlet-light" | "theme-orvlet-dim" | "theme-orvlet-dark" | null. */
  themeClass: string | null;
  variables: Record<string, string>;
  attributes: Record<string, string>;
}

export interface BootThemeRoot {
  classList: {
    contains(name: string): boolean;
    toggle(name: string, force?: boolean): void;
  };
  style: {
    getPropertyValue(name: string): string;
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
  };
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

interface BootThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const COLOR_VARS_ATTRIBUTE = "data-color-theme-vars";
const CODE_VARS_ATTRIBUTE = "data-code-theme-vars";
const FONT_VARIABLES = ["--font-sans", "--font-mono", "--theme-stage-backdrop"];
const ROOT_ATTRIBUTES = [
  "data-theme-appearance",
  "data-color-theme",
  "data-code-theme",
  "data-code-appearance",
  "data-code-theme-independent",
  "data-accent",
  "data-contrast",
  "data-reduce-motion",
  "data-transcript-width",
  "data-prose-width",
  "data-presentation-mode",
];
const MAX_VARIABLES = 256;

/** Snapshot the theme currently applied to the root element. */
export function snapshotBootThemeRecord(root: BootThemeRoot): BootThemeRecord {
  const variables: Record<string, string> = {};
  const colorNames = (root.getAttribute(COLOR_VARS_ATTRIBUTE) ?? "").split(",").filter(Boolean);
  const codeNames = (root.getAttribute(CODE_VARS_ATTRIBUTE) ?? "").split(",").filter(Boolean);
  const allNames = [...new Set([...colorNames, ...codeNames, ...FONT_VARIABLES])];
  for (const name of allNames.slice(0, MAX_VARIABLES)) {
    const value = root.style.getPropertyValue(name).trim();
    if (value) variables[name] = value;
  }
  const attributes: Record<string, string> = {};
  for (const name of ROOT_ATTRIBUTES) {
    const value = root.getAttribute(name);
    if (value) attributes[name] = value;
  }
  return {
    dark: root.classList.contains("dark"),
    themeClass: root.classList.contains("theme-orvlet-dim")
      ? "theme-orvlet-dim"
      : root.classList.contains("theme-orvlet-dark")
        ? "theme-orvlet-dark"
        : root.classList.contains("theme-orvlet-light")
          ? "theme-orvlet-light"
          : null,
    variables,
    attributes,
  };
}

/** Normalize untrusted stored data; anything unusable is dropped field by field. */
export function normalizeBootThemeRecord(raw: unknown): BootThemeRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.dark !== "boolean") return null;
  const themeClass =
    record.themeClass === "theme-orvlet-dim" ||
    record.themeClass === "theme-orvlet-dark" ||
    record.themeClass === "theme-orvlet-light"
      ? record.themeClass
      : null;
  const readStringMap = (value: unknown): Record<string, string> => {
    const out: Record<string, string> = {};
    if (typeof value !== "object" || value === null) return out;
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === "string" && entry.length <= 512) out[key.slice(0, 80)] = entry;
      if (Object.keys(out).length >= MAX_VARIABLES) break;
    }
    return out;
  };
  return {
    dark: record.dark,
    themeClass,
    variables: readStringMap(record.variables),
    attributes: readStringMap(record.attributes),
  };
}

export function readBootThemeRecord(storage: BootThemeStorage | null | undefined): BootThemeRecord | null {
  try {
    const raw = storage?.getItem(BOOT_THEME_STORAGE_KEY);
    return raw ? normalizeBootThemeRecord(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function writeBootThemeRecord(
  storage: BootThemeStorage | null | undefined,
  record: BootThemeRecord,
): void {
  try {
    storage?.setItem(BOOT_THEME_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Storage unavailable: the next launch falls back to computing the boot theme.
  }
}

/** Refresh the stored record from the root's currently applied theme. */
export function refreshBootThemeRecord(
  root: BootThemeRoot,
  storage: BootThemeStorage | null | undefined,
): void {
  try {
    writeBootThemeRecord(storage, snapshotBootThemeRecord(root));
  } catch {
    // A snapshot failure must never break theme application.
  }
}

/**
 * Checks whether a cached boot record matches the live expected appearance (`light` | `dim` | `dark`).
 * Used when `themePreference` is `"system"` so an OS Light/Dark change or `preferDimForSystemDark`
 * change while Orvlet was closed never paints a stale appearance's palette on frame one.
 */
export function isBootThemeRecordMatchingAppearance(
  record: BootThemeRecord,
  expectedAppearance: "light" | "dim" | "dark",
): boolean {
  const expectedClass = `theme-orvlet-${expectedAppearance}`;
  if (record.themeClass) return record.themeClass === expectedClass;
  const recordedAppearance = record.attributes["data-theme-appearance"];
  if (recordedAppearance === "light" || recordedAppearance === "dim" || recordedAppearance === "dark") {
    return recordedAppearance === expectedAppearance;
  }
  return expectedAppearance === "light" ? !record.dark : record.dark && expectedAppearance === "dark";
}

/** Paint a stored record onto the root before first paint. */
export function applyBootThemeRecord(root: BootThemeRoot, record: BootThemeRecord): void {
  root.classList.toggle("dark", record.dark);
  root.classList.toggle("theme-orvlet-dim", record.themeClass === "theme-orvlet-dim");
  root.classList.toggle("theme-orvlet-dark", record.themeClass === "theme-orvlet-dark");
  root.classList.toggle("theme-orvlet-light", record.themeClass === "theme-orvlet-light");
  for (const [name, value] of Object.entries(record.variables)) {
    root.style.setProperty(name, value);
  }
  const colorNames: string[] = [];
  const codeNames: string[] = [];
  for (const name of Object.keys(record.variables)) {
    if (FONT_VARIABLES.includes(name)) continue;
    if (name.startsWith("--code-")) codeNames.push(name);
    else colorNames.push(name);
  }
  if (colorNames.length > 0) root.setAttribute(COLOR_VARS_ATTRIBUTE, colorNames.join(","));
  if (codeNames.length > 0) root.setAttribute(CODE_VARS_ATTRIBUTE, codeNames.join(","));
  for (const [name, value] of Object.entries(record.attributes)) {
    root.setAttribute(name, value);
  }
  if (!record.attributes["data-theme-appearance"]) {
    const inferred =
      record.themeClass === "theme-orvlet-dim"
        ? "dim"
        : record.themeClass === "theme-orvlet-dark" || record.dark
          ? "dark"
          : "light";
    root.setAttribute("data-theme-appearance", inferred);
  }
}
