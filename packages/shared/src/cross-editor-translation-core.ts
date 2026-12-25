/**
 * Shared cross-editor theme translation types and helpers (specs/cross-editor-compatibility.md).
 * Internal to @orvlet/shared: the public surface is cross-editor-translation.ts, which re-exports
 * the public pieces below. Pure: no I/O, no network.
 */
import {
  isThemeColorValue,
  validateUserColorTheme,
  type ThemeAppearance,
  type ThemeTokenName,
  type ThemeTokens,
  type UserColorTheme,
} from "./color-themes.js";

export type CrossEditorStatus = "usable-now" | "translatable" | "metadata-only" | "unsupported";

export interface CrossEditorPiece {
  kind: string;
  status: CrossEditorStatus;
  detail: string;
  count?: number;
  items?: string[];
  /** Declared configuration defaults, verbatim, for review only; never applied (spec: metadata kinds). */
  suggestions?: { key: string; defaultValue: string }[];
}

export interface CrossEditorProvenance {
  sourceName?: string;
  publisher?: string;
  license?: string;
  fileLabel?: string;
}

export const VS_CODE_THEME_MAX_BYTES = 256 * 1024;
export const JETBRAINS_THEME_MAX_BYTES = 1024 * 1024;
export const JETBRAINS_UI_THEME_MAX_BYTES = 256 * 1024;
export const NOVA_THEME_MAX_BYTES = 256 * 1024;
export const MAX_LISTED_IGNORED_KEYS = 40;
export const MAX_LISTED_UNSUPPORTED_ITEMS = 20;

/** Which source format a theme translation came from. */
export type CrossEditorThemeFormat = "vscode" | "jetbrains-icls" | "jetbrains-theme-json" | "nova-css";

export interface CrossEditorThemeReport {
  provenance: CrossEditorProvenance;
  /** The source format that was translated; absent only in reports built before it existed. */
  format?: CrossEditorThemeFormat;
  appearance?: ThemeAppearance;
  mapped: { token: ThemeTokenName; from: string }[]; // token <- the source key its color came from
  invalidColors: { key: string; value: string }[]; // not plain CSS colors; skipped, never carried into CSS
  ignoredColorKeys: string[]; // capped list; ignoredColorKeyCount is exact
  ignoredColorKeyCount: number;
  unsupported: CrossEditorPiece[];
  notes: string[];
}

export interface CrossEditorThemeTranslation {
  theme?: UserColorTheme;
  error?: string;
  report: CrossEditorThemeReport;
}

export interface VsCodeThemeProvenanceInput {
  fileLabel?: string;
  publisher?: string;
  license?: string;
  /** The extension manifest's `uiTheme` for this theme, when known. */
  uiTheme?: string;
  /** Path of the entry file inside the virtual package root. Defaults to the file label or root. */
  entryPath?: string;
  /** Canonical root-relative names to text already obtained from this local package. */
  packageFiles?: ReadonlyMap<string, string>;
  /** Optional synchronous lookup of already-local contents using canonical package paths. */
  loadPackageFile?: (packagePath: string) => string | undefined;
}

/** Provenance a caller may attach to a JetBrains or Nova theme import (never invented here). */
export interface CrossEditorThemeProvenanceInput {
  fileLabel?: string;
  publisher?: string;
  license?: string;
}
export function emptyReport(
  format: CrossEditorThemeFormat,
  input: CrossEditorThemeProvenanceInput,
): CrossEditorThemeReport {
  return {
    provenance: {
      ...(input.fileLabel ? { fileLabel: input.fileLabel } : {}),
      ...(input.publisher ? { publisher: input.publisher } : {}),
      ...(input.license ? { license: input.license } : {}),
    },
    format,
    mapped: [],
    invalidColors: [],
    ignoredColorKeys: [],
    ignoredColorKeyCount: 0,
    unsupported: [],
    notes: [],
  };
}

export interface NormalizedThemeColor {
  value: string;
  note?: string;
  /** A lower-fidelity value used only when no flat color is available. */
  fallback?: boolean;
}

/** Maps each token to the first valid flat color, then to the first supported fallback. */
export function mapTokens(
  report: CrossEditorThemeReport,
  colors: ReadonlyMap<string, unknown>,
  fallbacks: Partial<Record<ThemeTokenName, readonly string[]>>,
  normalize: (raw: string, key: string) => NormalizedThemeColor | undefined = (raw) =>
    isThemeColorValue(raw) ? { value: raw.trim() } : undefined,
): { tokens: ThemeTokens; usedKeys: Set<string> } {
  const tokens: ThemeTokens = {};
  const usedKeys = new Set<string>();
  const reportedInvalidKeys = new Set<string>();
  const noted = new Set<string>();
  for (const [token, keys] of Object.entries(fallbacks) as [ThemeTokenName, readonly string[]][]) {
    let selected: { key: string; color: NormalizedThemeColor } | undefined;
    for (const key of keys) {
      const raw = colors.get(key);
      if (raw === undefined) continue;
      const color = typeof raw === "string" ? normalize(raw, key) : undefined;
      if (!color || !isThemeColorValue(color.value)) {
        if (!reportedInvalidKeys.has(key)) {
          reportedInvalidKeys.add(key);
          report.invalidColors.push({ key, value: String(raw).slice(0, 80) });
        }
        continue;
      }
      if (!selected || !color.fallback) selected = { key, color };
      if (!color.fallback) break;
    }
    if (!selected) continue;
    const { key, color } = selected;
    tokens[token] = color.value;
    report.mapped.push({ token, from: key });
    usedKeys.add(key);
    if (color.note && !noted.has(key)) {
      noted.add(key);
      report.notes.push(`${key} — ${color.note}`);
    }
  }
  return { tokens, usedKeys };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

/** Names, schema-validates and packages a translated theme, or fails with the schema's reason. */
export function finishTranslation(
  report: CrossEditorThemeReport,
  rawName: string,
  appearance: ThemeAppearance,
  tokens: ThemeTokens,
): CrossEditorThemeTranslation {
  if (Object.keys(tokens).length === 0) {
    return { error: "None of the theme's colors map to an Orvlet color token.", report };
  }
  let name = rawName.trim();
  if (name === "") name = "Imported theme";
  if (name.length > 60) {
    name = name.slice(0, 60).trimEnd();
    report.notes.push("The theme name was shortened to 60 characters.");
  }
  const validated = validateUserColorTheme({ name, [appearance]: tokens });
  if (!validated.ok)
    return { error: `The translated theme is not valid: ${validated.error}`, report };
  return { theme: validated.theme, report };
}

export function fileStem(fileLabel: string | undefined): string {
  return fileLabel?.replace(/\.[^.]+$/u, "").trim() ?? "";
}

// ------------------------------------------------------------ JSON with comments (declarative files)

function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      out += char;
      if (char === "\\") {
        out += text[index + 1] ?? "";
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      out += "\n";
    } else if (char === "/" && text[index + 1] === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index += 1;
      out += " ";
    } else {
      out += char;
    }
  }
  return out;
}

function stripTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      out += char;
      if (char === "\\") {
        out += text[index + 1] ?? "";
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') inString = true;
    if (char === ",") {
      let next = index + 1;
      while (next < text.length && /\s/u.test(text[next]!)) next += 1;
      if (text[next] === "}" || text[next] === "]") continue;
    }
    out += char;
  }
  return out;
}

/** Strict JSON, or the JSON-with-comments form cross-editor declarative files use. Data only. */
export function parseCrossEditorJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    try {
      return { ok: true, value: JSON.parse(stripTrailingCommas(stripJsonComments(text))) };
    } catch {
      return { ok: false };
    }
  }
}
