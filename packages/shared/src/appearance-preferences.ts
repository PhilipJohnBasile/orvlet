/* eslint-disable max-lines -- normalization, schema and defaults of one preference record stay together */
/**
 * Appearance preferences (specs/settings-structure.md, DESIGN.md "Appearance preferences").
 * Pure: no DOM access. The renderer applies them as root attributes and CSS variables.
 */
import { normalizeBackgroundImage, type BackgroundImagePreference } from "./appearance-background.js";
import { z } from "zod";
import {
  CODE_OPEN_WEIGHT_FONTS,
  INTERFACE_OPEN_WEIGHT_FONTS,
  fontFamily,
  importedFontIdSchema,
  openWeightFont,
} from "./open-weight-fonts.js";
import { seasonalThemeForDate } from "./seasonal-themes.js";
import {
  COLOR_THEME_IDS,
  validateUserColorTheme,
  type ColorThemeId,
  type ThemeAppearance,
  type UserColorTheme,
} from "./color-themes.js";
import { PUBLISHED_THEME_ID_PATTERN, validateCustomThemeCss } from "./custom-theme-css.js";

export const APPEARANCE_PREFERENCES_VERSION = 1;

export const INTERFACE_FONTS = ["system", "rounded", "serif", "helvetica", "avenir", ...INTERFACE_OPEN_WEIGHT_FONTS] as const;
export const CODE_FONTS = ["system", "menlo", "courier", ...CODE_OPEN_WEIGHT_FONTS] as const;
const interfaceFontSchema = z.union([z.enum(INTERFACE_FONTS), importedFontIdSchema]);
const codeFontSchema = z.union([z.enum(CODE_FONTS), importedFontIdSchema]);
export const ACCENT_COLORS = ["default", "blue", "purple", "green", "orange", "pink"] as const;
export const CONTRAST_PREFERENCES = ["system", "standard", "increased"] as const;
/** `system` follows `prefers-reduced-motion`; `on` always reduces. The OS setting always wins. */
export const REDUCE_MOTION_PREFERENCES = ["system", "on"] as const;
/** Conversation column width (specs/task-quick-actions.md §6); `medium` is the previous width. */
export const TRANSCRIPT_WIDTHS = ["narrow", "medium", "wide"] as const;
export const INTERACTIVE_ANSWER_MODES = ["automatic", "collapsed"] as const;
/** Assistant reply text bounds (specs/t3-community-requests.md); absent follows the interface size. */
export const ASSISTANT_FONT_SIZE_MIN_PX = 12;
export const ASSISTANT_FONT_SIZE_MAX_PX = 20;

/** Prose width of the conversation (specs/app-ui-refresh-2026-10.md §2); tables and code stay full width. */
export const PROSE_WIDTHS = ["full", "readable"] as const;
/** Presentation mode hides account email, organization name and home path (§1). */
export const PRESENTATION_MODES = ["off", "on"] as const;
/** Where the terminal shortcut and environment actions open terminals (§3). */
export const TERMINAL_LOCATIONS = ["bottom", "right"] as const;

export const MESSAGE_TIME_FORMATS = ["system", "12-hour", "24-hour"] as const;
/** Whether the header location strip always lists the repository's worktrees (row 2488); `automatic` shows none. */
export const WORKTREE_LIST_MODES = ["automatic", "always"] as const;
export type MessageTimeFormat = (typeof MESSAGE_TIME_FORMATS)[number];
/** Rows of the thread details card, in display order (row 3196; specs/sidebar-organization.md "Hover cards"). */
export const TASK_DETAILS_ROWS = ["status", "model", "branch", "pullRequests", "changes", "usage", "servers", "relationships", "project", "updated"] as const;
export type TaskDetailsRow = (typeof TASK_DETAILS_ROWS)[number];

export type InterfaceFont = z.infer<typeof interfaceFontSchema>;
export type CodeFont = z.infer<typeof codeFontSchema>;
export type AccentColor = (typeof ACCENT_COLORS)[number];
export type ContrastPreference = (typeof CONTRAST_PREFERENCES)[number];
export type ReduceMotionPreference = (typeof REDUCE_MOTION_PREFERENCES)[number];
export type TranscriptWidth = (typeof TRANSCRIPT_WIDTHS)[number];
export function normalizeAssistantFontSize(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(
    ASSISTANT_FONT_SIZE_MAX_PX,
    Math.max(ASSISTANT_FONT_SIZE_MIN_PX, Math.round(value)),
  );
}
/** Row 3150: panel animation 0 to 400 ms; absent keeps the built-in 200 ms. Ignored when motion is reduced. */
export const PANEL_ANIMATION_MIN_MS = 0;
export const PANEL_ANIMATION_MAX_MS = 400;
export function normalizePanelAnimationMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(PANEL_ANIMATION_MAX_MS, Math.max(PANEL_ANIMATION_MIN_MS, Math.round(value)));
}
/** Row 3150: the composer text font; absent follows the interface font. */
export const PROMPT_FONTS = ["interface", "code"] as const;
export type PromptFont = (typeof PROMPT_FONTS)[number];
/** Row 3150: macOS/WebKit font smoothing; absent leaves the system default. */
export const FONT_SMOOTHING_MODES = ["auto", "antialiased", "subpixel"] as const;
export type FontSmoothing = (typeof FONT_SMOOTHING_MODES)[number];
/** Wave 11E #22: Solid (opaque default) vs optional translucent Glass vibrancy variant. */
export const SURFACE_STYLES = ["solid", "glass"] as const;
export type SurfaceStyle = (typeof SURFACE_STYLES)[number];
/** Row 3196: the rows of the thread details card (Session info) a user can hide or bring back. */
export const SESSION_INFO_ROWS = [
  { id: "environment", label: "Environment (branch)" },
  { id: "context", label: "Context (usage)" },
  { id: "connectors", label: "Connectors" },
  { id: "outputs", label: "Outputs" },
  { id: "changes", label: "Changes" },
  { id: "pullRequests", label: "Pull requests" },
  { id: "servers", label: "Servers" },
  { id: "background", label: "Background tasks" },
  { id: "relationships", label: "Relationships" },
] as const;
export function normalizeSessionInfoHiddenRows(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const known = new Set<string>(SESSION_INFO_ROWS.map((row) => row.id));
  const rows = [...new Set(value.filter((entry): entry is string => typeof entry === "string" && known.has(entry)))];
  return rows.length > 0 ? rows : undefined;
}
export type ProseWidth = (typeof PROSE_WIDTHS)[number];
export type PresentationMode = (typeof PRESENTATION_MODES)[number];
export type TerminalLocation = (typeof TERMINAL_LOCATIONS)[number];

/** The six theme slots: appearance (light/dim/dark) x contrast level (default/high) (specs/themes.md, "Theme slots"). */
export const THEME_SLOT_KEYS = ["light-default", "light-high", "dim-default", "dim-high", "dark-default", "dark-high"] as const;
export type ThemeSlotKey = (typeof THEME_SLOT_KEYS)[number];
/** Code theme Mix-and-Match (specs/themes.md): `"match-app"` follows the active App theme, or pick any theme id independently. */
export const CODE_THEME_MATCH_APP = "match-app" as const;
export type CodeThemeId = typeof CODE_THEME_MATCH_APP | ColorThemeId;
export const CODE_THEME_IDS: readonly CodeThemeId[] = [CODE_THEME_MATCH_APP, ...COLOR_THEME_IDS];
export const CODE_THEME_APPEARANCES = ["match-app", "light", "dim", "dark"] as const;
export type CodeThemeAppearance = (typeof CODE_THEME_APPEARANCES)[number];

export interface AppearancePreferences {
  version: typeof APPEARANCE_PREFERENCES_VERSION;
  interfaceFont: InterfaceFont;
  codeFont: CodeFont;
  accent: AccentColor;
  contrast: ContrastPreference;
  reduceMotion: ReduceMotionPreference;
  transcriptWidth: TranscriptWidth;
  proseWidth: ProseWidth;
  presentationMode: PresentationMode;
  defaultTerminalLocation: TerminalLocation;
  interactiveAnswers: (typeof INTERACTIVE_ANSWER_MODES)[number];
  messageTimeFormat: MessageTimeFormat;
  worktreeList: (typeof WORKTREE_LIST_MODES)[number];
  /** Thread details card rows the user hid; the title is always shown (row 3196). */
  taskDetailsHiddenRows: TaskDetailsRow[];
  /** Color theme (specs/themes.md); `custom` uses `customTheme`. */
  colorTheme: ColorThemeId;
  /** Independent code/editor theme for Mix-and-Match (specs/themes.md); absent or `"match-app"` follows the active App theme. */
  codeTheme?: CodeThemeId;
  /** Independent appearance polarity for code surfaces (`"match-app"` | `"light"` | `"dim"` | `"dark"`). Absent follows App appearance. */
  codeThemeAppearance?: CodeThemeAppearance;
  /** The user's theme file, validated; absent when none was loaded. */
  customTheme?: UserColorTheme;
  /** Sandboxed local-only custom CSS overlay (<= 100 KB, specs/themes.md WS-2E). */
  customThemeCss?: string;
  /** Active published theme id from `{userData}/themes/` when a published theme is selected. */
  publishedThemeId?: string;
  /** Basemap under places cards (specs/places-basemap.md); absent means schematic only. */
  placesBasemap?: PlacesBasemapPreference;
  /**
   * Read-only notice (specs/themes.md, "Theme slots"): the stored color theme id that is not available
   * in this build (unknown id, or `custom` without a valid theme file). The theme in use is then the
   * default. Never written back: normalizing a changed preference drops it.
   */
  unavailableThemeId?: string;
  /**
   * Optional theme per slot. A slot without an entry uses `colorTheme`. Mode and contrast pick the slot
   * (`resolveThemeSlot`); the chosen theme family is still `colorTheme`.
   */
  slotThemes?: Partial<Record<ThemeSlotKey, ColorThemeId>>;
  /** Read-only notice: configured slot theme ids this build cannot use (dropped from `slotThemes`). Never written back. */
  unavailableSlotThemes?: Partial<Record<ThemeSlotKey, string>>;
  /** Switch to the seasonal or holiday theme for the local date (specs/themes.md). Absent means off. */
  autoSeasonalThemes?: boolean;
  /** A local image behind the app with a contrast-safe opacity (specs/background-image-opacity.md). Absent means the theme background. */
  backgroundImage?: BackgroundImagePreference;
  /**
   * Assistant reply text size in px, independent of the interface font (specs/t3-community-requests.md).
   * Absent follows the interface size.
   */
  assistantFontSize?: number;
  /** The composer dock uses the whole conversation pane width (specs/t3-community-requests.md). Off by default. */
  fullWidthComposer?: boolean;
  /** Sidebar task rows use a shorter single-line row (specs/t3-community-requests.md). Off by default. */
  compactSidebarRows?: boolean;
  /** Files and @ mentions reveal paths matched by .gitignore (specs/t3-community-requests.md). Off by default. */
  showIgnoredFiles?: boolean;
  /** Row 3150: panel open/close animation in ms (0 to 400). Absent keeps the built-in timing. */
  panelAnimationMs?: number;
  /** Row 3150: the composer's font. Absent follows the interface font. */
  promptFont?: PromptFont;
  /** Row 3150: the terminals' font, independent of the code font. Absent keeps the terminal setting. */
  terminalFont?: CodeFont;
  /** Row 3150: wrap long lines in code blocks and diffs. Absent keeps the built-in behavior. */
  codeWordWrap?: boolean;
  /** Absent uses the selected font's normal ligature behavior. */
  codeLigatures?: boolean;
  /** Row 3150: font smoothing. Absent is the system default. */
  fontSmoothing?: FontSmoothing;
  /** Wave 11E #22: Solid (opaque default) vs optional translucent Glass vibrancy variant. */
  surfaceStyle?: SurfaceStyle;
  /** Row 3149: typeset LaTeX in chat and previews. Absent means on. */
  renderMath?: boolean;
  /** Row 3196: Session info rows the user hid (ids from `SESSION_INFO_ROWS`). Absent shows every row. */
  sessionInfoHiddenRows?: string[];
  /** Row 3151: feedback when an appshot is captured; each is on unless set to false. */
  appshotSound?: boolean;
  appshotFlash?: boolean;
  appshotFlyIn?: boolean;
  /** Row 3192: keep the context strip (permission level) under the composer of active threads. Absent means off. */
  composerContext?: boolean;
}

/** A user-chosen basemap source for places cards (specs/places-basemap.md). */
export type PlacesBasemapPreference =
  | { kind: "pack"; path: string; name: string }
  | { kind: "url"; template: string; attribution: string; consentedAt: string };

export const PLACES_BASEMAP_TEMPLATE_MAX_CHARS = 500;
export const PLACES_BASEMAP_ATTRIBUTION_MAX_CHARS = 200;
export const PLACES_BASEMAP_PATH_MAX_CHARS = 4_096;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Why a tile URL template is refused, or null when it is acceptable: https (or http on a loopback
 * host), `{z}`, `{x}` and `{y}`, no credentials, at most 500 characters.
 */
export function placesBasemapTemplateIssue(template: string): string | null {
  if (!template || template.length > PLACES_BASEMAP_TEMPLATE_MAX_CHARS) return "A tile URL is 1 to 500 characters.";
  if (!["{z}", "{x}", "{y}"].every((token) => template.includes(token))) return "A tile URL contains {z}, {x} and {y}.";
  let url: URL;
  try {
    url = new URL(template.replaceAll("{z}", "0").replaceAll("{x}", "0").replaceAll("{y}", "0"));
  } catch {
    return "The tile URL is not a valid URL.";
  }
  if (url.username || url.password) return "A tile URL cannot contain a user name or password.";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return null;
  return "A tile URL uses https (http only on this computer).";
}

/** The stored basemap choice, or undefined (schematic) when it is absent or invalid in any way. */
export function normalizePlacesBasemap(value: unknown): PlacesBasemapPreference | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.kind === "pack") {
    const { path, name } = raw;
    if (typeof path !== "string" || typeof name !== "string") return undefined;
    if (!path.startsWith("/") || path.length > PLACES_BASEMAP_PATH_MAX_CHARS || !/\.(mbtiles|pmtiles)$/iu.test(path)) return undefined;
    const label = name.trim();
    if (!label || label.length > 200) return undefined;
    return { kind: "pack", path, name: label };
  }
  if (raw.kind === "url") {
    const { template, attribution, consentedAt } = raw;
    if (typeof template !== "string" || placesBasemapTemplateIssue(template)) return undefined;
    if (typeof attribution !== "string") return undefined;
    const credit = attribution.trim();
    if (!credit || credit.length > PLACES_BASEMAP_ATTRIBUTION_MAX_CHARS) return undefined;
    if (typeof consentedAt !== "string" || !Number.isFinite(Date.parse(consentedAt))) return undefined;
    return { kind: "url", template, attribution: credit, consentedAt };
  }
  return undefined;
}

export const DEFAULT_APPEARANCE_PREFERENCES: AppearancePreferences = Object.freeze({
  version: APPEARANCE_PREFERENCES_VERSION,
  interfaceFont: "system",
  codeFont: "system",
  accent: "default",
  contrast: "system",
  reduceMotion: "system",
  transcriptWidth: "medium",
  proseWidth: "readable",
  presentationMode: "off",
  defaultTerminalLocation: "bottom",
  interactiveAnswers: "automatic",
  messageTimeFormat: "system",
  worktreeList: "automatic",
  taskDetailsHiddenRows: [],
  colorTheme: "clean",
}) as AppearancePreferences;

const INTERFACE_FONT_STACKS = {
  rounded: 'ui-rounded, "SF Pro Rounded", system-ui, -apple-system, "Segoe UI", sans-serif',
  serif: 'ui-serif, "New York", "Iowan Old Style", Georgia, "Times New Roman", serif',
  helvetica: '"Helvetica Neue", Helvetica, Arial, system-ui, sans-serif',
  avenir: '"Avenir Next", Avenir, "Segoe UI", system-ui, sans-serif',
};

const MONO_FALLBACK = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Courier New", monospace';

const LEGACY_CODE_FONT_STACKS = {
  menlo: `Menlo, Monaco, ${MONO_FALLBACK}`,
  "cascadia-code": `"Cascadia Code", "Cascadia Mono", ${MONO_FALLBACK}`,
  courier: `"Courier New", Courier, ${MONO_FALLBACK}`,
};

export function interfaceFontStack(id: InterfaceFont): string | null {
  if (id === "system") return null;
  if (id in INTERFACE_FONT_STACKS) return INTERFACE_FONT_STACKS[id as keyof typeof INTERFACE_FONT_STACKS];
  return `"${fontFamily(id as Parameters<typeof fontFamily>[0])}", system-ui, -apple-system, sans-serif`;
}

export function codeFontStack(id: CodeFont): string | null {
  if (id === "system") return null;
  if (id === "menlo" || id === "courier") return LEGACY_CODE_FONT_STACKS[id];
  const catalog = openWeightFont(id);
  const fallback = id === "cascadia-code" ? LEGACY_CODE_FONT_STACKS[id] : MONO_FALLBACK;
  const systemFace = catalog?.bundled ? `"${catalog.name}", ` : "";
  return `"${fontFamily(id)}", ${systemFace}${fallback}`;
}

function pick<T extends string>(values: readonly T[], value: unknown, fallback: T): T {
  return typeof value === "string" && (values as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

/** Field-by-field: an invalid field takes its default without touching the others. */
export function normalizeAppearancePreferences(value: unknown): AppearancePreferences {
  const raw =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const d = DEFAULT_APPEARANCE_PREFERENCES;
  // An invalid stored theme is dropped; the other fields stay (specs/themes.md).
  const customTheme =
    raw.customTheme === undefined ? undefined : validateUserColorTheme(raw.customTheme);
  const validCustomTheme = customTheme?.ok ? customTheme.theme : undefined;
  const customThemeCssResult =
    typeof raw.customThemeCss === "string" && raw.customThemeCss.length > 0
      ? validateCustomThemeCss(raw.customThemeCss)
      : undefined;
  const validCustomThemeCss = customThemeCssResult?.ok ? customThemeCssResult.css : undefined;
  const publishedThemeId =
    typeof raw.publishedThemeId === "string" && PUBLISHED_THEME_ID_PATTERN.test(raw.publishedThemeId.trim())
      ? raw.publishedThemeId.trim()
      : undefined;
  const colorTheme = pick(COLOR_THEME_IDS, raw.colorTheme, d.colorTheme);
  const rawCodeTheme = pick(CODE_THEME_IDS, raw.codeTheme, CODE_THEME_MATCH_APP);
  const codeTheme =
    rawCodeTheme === CODE_THEME_MATCH_APP || (rawCodeTheme === "custom" && !validCustomTheme)
      ? undefined
      : rawCodeTheme;
  const rawCodeThemeAppearance = pick(CODE_THEME_APPEARANCES, raw.codeThemeAppearance, "match-app");
  const codeThemeAppearance = rawCodeThemeAppearance === "match-app" ? undefined : rawCodeThemeAppearance;
  // The notice is computed from the stored id, and an already-computed notice is carried through, so the
  // settings snapshot (read through this function once) still shows it to Settings. Writers strip it.
  const unavailableThemeId =
    findUnavailableThemeId(raw.colorTheme, validCustomTheme !== undefined) ??
    cleanThemeNotice(raw.unavailableThemeId);
  const placesBasemap = normalizePlacesBasemap(raw.placesBasemap);
  const backgroundImage = normalizeBackgroundImage(raw.backgroundImage);
  const assistantFontSize = normalizeAssistantFontSize(raw.assistantFontSize);
  const slots = normalizeSlotThemes(raw.slotThemes, validCustomTheme !== undefined);
  const carriedSlotNotices = carriedSlotThemeNotices(raw.unavailableSlotThemes);
  const unavailableSlotThemes = { ...carriedSlotNotices, ...slots.unavailable };
  const terminalFont = codeFontSchema.safeParse(raw.terminalFont).data;
  return {
    version: APPEARANCE_PREFERENCES_VERSION,
    interfaceFont: interfaceFontSchema.safeParse(raw.interfaceFont).data ?? d.interfaceFont,
    codeFont: codeFontSchema.safeParse(raw.codeFont).data ?? d.codeFont,
    accent: pick(ACCENT_COLORS, raw.accent, d.accent),
    contrast: pick(CONTRAST_PREFERENCES, raw.contrast, d.contrast),
    reduceMotion: pick(REDUCE_MOTION_PREFERENCES, raw.reduceMotion, d.reduceMotion),
    transcriptWidth: pick(TRANSCRIPT_WIDTHS, raw.transcriptWidth, d.transcriptWidth),
    proseWidth: pick(PROSE_WIDTHS, raw.proseWidth, d.proseWidth),
    presentationMode: pick(PRESENTATION_MODES, raw.presentationMode, d.presentationMode),
    defaultTerminalLocation: pick(TERMINAL_LOCATIONS, raw.defaultTerminalLocation, d.defaultTerminalLocation),
    interactiveAnswers: pick(INTERACTIVE_ANSWER_MODES, raw.interactiveAnswers, d.interactiveAnswers),
    messageTimeFormat: pick(MESSAGE_TIME_FORMATS, raw.messageTimeFormat, d.messageTimeFormat),
    worktreeList: pick(WORKTREE_LIST_MODES, raw.worktreeList, d.worktreeList),
    taskDetailsHiddenRows: TASK_DETAILS_ROWS.filter((row) => Array.isArray(raw.taskDetailsHiddenRows) && (raw.taskDetailsHiddenRows as unknown[]).includes(row)),
    colorTheme: colorTheme === "custom" && !validCustomTheme ? d.colorTheme : colorTheme,
    ...(codeTheme ? { codeTheme } : {}),
    ...(codeThemeAppearance ? { codeThemeAppearance } : {}),
    ...(validCustomTheme ? { customTheme: validCustomTheme } : {}),
    ...(validCustomThemeCss ? { customThemeCss: validCustomThemeCss } : {}),
    ...(publishedThemeId ? { publishedThemeId } : {}),
    ...(placesBasemap ? { placesBasemap } : {}),
    ...(raw.autoSeasonalThemes === true ? { autoSeasonalThemes: true } : {}),
    ...(backgroundImage ? { backgroundImage } : {}),
    ...(assistantFontSize !== undefined ? { assistantFontSize } : {}),
    ...(raw.fullWidthComposer === true ? { fullWidthComposer: true } : {}),
    ...(raw.compactSidebarRows === true ? { compactSidebarRows: true } : {}),
    ...(raw.showIgnoredFiles === true ? { showIgnoredFiles: true } : {}),
    ...(normalizePanelAnimationMs(raw.panelAnimationMs) !== undefined ? { panelAnimationMs: normalizePanelAnimationMs(raw.panelAnimationMs)! } : {}),
    ...(raw.promptFont === "code" ? { promptFont: "code" as const } : {}),
    ...(terminalFont && terminalFont !== "system" ? { terminalFont } : {}),
    ...(typeof raw.codeLigatures === "boolean" ? { codeLigatures: raw.codeLigatures } : {}),
    ...(typeof raw.codeWordWrap === "boolean" ? { codeWordWrap: raw.codeWordWrap } : {}),
    ...(raw.renderMath === false ? { renderMath: false } : {}),
    ...(typeof raw.composerContext === "boolean" ? { composerContext: raw.composerContext } : {}),
    ...(raw.appshotSound === false ? { appshotSound: false } : {}),
    ...(raw.appshotFlash === false ? { appshotFlash: false } : {}),
    ...(raw.appshotFlyIn === false ? { appshotFlyIn: false } : {}),
    ...(normalizeSessionInfoHiddenRows(raw.sessionInfoHiddenRows) ? { sessionInfoHiddenRows: normalizeSessionInfoHiddenRows(raw.sessionInfoHiddenRows)! } : {}),
    ...(raw.fontSmoothing === "antialiased" || raw.fontSmoothing === "subpixel" ? { fontSmoothing: raw.fontSmoothing as FontSmoothing } : {}),
    ...(raw.surfaceStyle === "glass" ? { surfaceStyle: "glass" as const } : {}),
    ...(unavailableThemeId ? { unavailableThemeId } : {}),
    ...(slots.slotThemes ? { slotThemes: slots.slotThemes } : {}),
    ...(Object.keys(unavailableSlotThemes).length > 0 ? { unavailableSlotThemes } : {}),
  };
}

function cleanThemeNotice(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 80);
  return cleaned || undefined;
}

function carriedSlotThemeNotices(value: unknown): Partial<Record<ThemeSlotKey, string>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const result: Partial<Record<ThemeSlotKey, string>> = {};
  for (const key of THEME_SLOT_KEYS) {
    const notice = cleanThemeNotice((value as Record<string, unknown>)[key]);
    if (notice) result[key] = notice;
  }
  return result;
}

/** Preferences without the read-only theme notices; every writer stores this form. */
export function stripThemeNotices(preferences: AppearancePreferences): AppearancePreferences {
  const { unavailableThemeId: _theme, unavailableSlotThemes: _slots, ...rest } = preferences;
  return rest;
}

/** Valid slot themes are kept; ids this build cannot use are reported (bounded) and dropped. */
export function normalizeSlotThemes(
  raw: unknown,
  hasValidCustomTheme: boolean,
): {
  slotThemes?: Partial<Record<ThemeSlotKey, ColorThemeId>>;
  unavailable?: Partial<Record<ThemeSlotKey, string>>;
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const slotThemes: Partial<Record<ThemeSlotKey, ColorThemeId>> = {};
  const unavailable: Partial<Record<ThemeSlotKey, string>> = {};
  for (const key of THEME_SLOT_KEYS) {
    const configured = record[key];
    if (configured === undefined || configured === null || configured === "") continue;
    const missing = findUnavailableThemeId(configured, hasValidCustomTheme);
    if (missing) unavailable[key] = missing;
    else if (typeof configured === "string") slotThemes[key] = configured as ColorThemeId;
  }
  return {
    ...(Object.keys(slotThemes).length > 0 ? { slotThemes } : {}),
    ...(Object.keys(unavailable).length > 0 ? { unavailable } : {}),
  };
}

/** The configured theme id this build cannot use, bounded and stripped of control characters. */
export function findUnavailableThemeId(configured: unknown, hasValidCustomTheme: boolean): string | undefined {
  if (typeof configured !== "string" || configured.length === 0) return undefined;
  if (configured === "custom") return hasValidCustomTheme ? undefined : "custom";
  if ((COLOR_THEME_IDS as readonly string[]).includes(configured)) return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = configured.replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 80);
  return cleaned || undefined;
}

export const appearancePreferencesSchema = z
  .unknown()
  .transform((value) => normalizeAppearancePreferences(value));

export const appearancePreferencesPatchSchema = z.strictObject({
  version: z.literal(APPEARANCE_PREFERENCES_VERSION),
  interfaceFont: interfaceFontSchema,
  codeFont: codeFontSchema,
  accent: z.enum(ACCENT_COLORS),
  contrast: z.enum(CONTRAST_PREFERENCES),
  reduceMotion: z.enum(REDUCE_MOTION_PREFERENCES),
  // Optional so a writer that predates the field still validates; normalization fills the default.
  transcriptWidth: z.enum(TRANSCRIPT_WIDTHS).optional(),
  proseWidth: z.enum(PROSE_WIDTHS).optional(),
  presentationMode: z.enum(PRESENTATION_MODES).optional(),
  defaultTerminalLocation: z.enum(TERMINAL_LOCATIONS).optional(),
  interactiveAnswers: z.enum(INTERACTIVE_ANSWER_MODES).optional(),
  messageTimeFormat: z.enum(MESSAGE_TIME_FORMATS).optional(),
  worktreeList: z.enum(WORKTREE_LIST_MODES).optional(),
  taskDetailsHiddenRows: z.array(z.enum(TASK_DETAILS_ROWS)).max(TASK_DETAILS_ROWS.length).optional(),
  // Optional for the same reason; the theme itself is validated like a theme file.
  colorTheme: z.enum(COLOR_THEME_IDS as [ColorThemeId, ...ColorThemeId[]]).optional(),
  codeTheme: z.enum(CODE_THEME_IDS as [CodeThemeId, ...CodeThemeId[]]).optional(),
  codeThemeAppearance: z.enum(CODE_THEME_APPEARANCES).optional(),
  customTheme: z
    .unknown()
    .optional()
    .superRefine((value, context) => {
      if (value === undefined) return;
      const result = validateUserColorTheme(value);
      if (!result.ok) context.addIssue({ code: "custom", message: result.error });
    }),
  customThemeCss: z
    .string()
    .optional()
    .superRefine((value, context) => {
      if (value === undefined || value.length === 0) return;
      const result = validateCustomThemeCss(value);
      if (!result.ok) context.addIssue({ code: "custom", message: result.error });
    }),
  publishedThemeId: z.string().trim().regex(PUBLISHED_THEME_ID_PATTERN).optional(),
  // Read-only notice from normalization; accepted so a round-tripped value validates, never stored.
  unavailableThemeId: z.string().max(80).optional(),
  autoSeasonalThemes: z.boolean().optional(),
  // Optional theme per slot; same ids as colorTheme. An unknown id is refused here and dropped by normalization when read.
  slotThemes: z
    .strictObject(
      Object.fromEntries(
        THEME_SLOT_KEYS.map((key) => [key, z.enum(COLOR_THEME_IDS as [ColorThemeId, ...ColorThemeId[]]).optional()]),
      ) as Record<ThemeSlotKey, z.ZodOptional<z.ZodEnum<{ [k in ColorThemeId]: k }>>>,
    )
    .optional(),
  unavailableSlotThemes: z.record(z.string(), z.string().max(80)).optional(),
  backgroundImage: z.unknown().optional().superRefine((value, context) => {
    if (value !== undefined && !normalizeBackgroundImage(value)) context.addIssue({ code: "custom", message: "Invalid background image." });
  }),
  // Optional; an invalid choice is refused here and dropped by normalization when read.
  placesBasemap: z
    .unknown()
    .optional()
    .superRefine((value, context) => {
      if (value !== undefined && !normalizePlacesBasemap(value))
        context.addIssue({ code: "custom", message: "Invalid places map background." });
    }),
  // specs/t3-community-requests.md; optional so older writers still validate.
  assistantFontSize: z
    .number()
    .int()
    .min(ASSISTANT_FONT_SIZE_MIN_PX)
    .max(ASSISTANT_FONT_SIZE_MAX_PX)
    .optional(),
  fullWidthComposer: z.boolean().optional(),
  compactSidebarRows: z.boolean().optional(),
  showIgnoredFiles: z.boolean().optional(),
  panelAnimationMs: z.number().int().min(PANEL_ANIMATION_MIN_MS).max(PANEL_ANIMATION_MAX_MS).optional(),
  promptFont: z.enum(PROMPT_FONTS).optional(),
  terminalFont: codeFontSchema.optional(),
  codeWordWrap: z.boolean().optional(),
  codeLigatures: z.boolean().optional(),
  fontSmoothing: z.enum(FONT_SMOOTHING_MODES).optional(),
  surfaceStyle: z.enum(SURFACE_STYLES).optional(),
  renderMath: z.boolean().optional(),
  composerContext: z.boolean().optional(),
  appshotSound: z.boolean().optional(),
  appshotFlash: z.boolean().optional(),
  appshotFlyIn: z.boolean().optional(),
  sessionInfoHiddenRows: z.array(z.string().max(40)).max(20).optional(),
});

export interface ResolvedAppearance {
  /** `--font-sans` override, or null for the built-in stack. */
  fontSans: string | null;
  /** `--font-mono` override, or null for the built-in stack. */
  fontMono: string | null;
  accent: AccentColor;
  increasedContrast: boolean;
  reduceMotion: boolean;
}

export function resolveAppearance(
  preferences: AppearancePreferences,
  system: { prefersMoreContrast: boolean; prefersReducedMotion: boolean },
): ResolvedAppearance {
  return {
    fontSans: interfaceFontStack(preferences.interfaceFont),
    fontMono: codeFontStack(preferences.codeFont),
    accent: preferences.accent,
    increasedContrast:
      preferences.contrast === "increased" ||
      (preferences.contrast === "system" && system.prefersMoreContrast),
    reduceMotion: preferences.reduceMotion === "on" || system.prefersReducedMotion,
  };
}

export type ThemeMode = "system" | "light" | "dim" | "dark";
export type ThemeContrastLevel = "default" | "high";

export interface ThemeSlot {
  appearance: ThemeAppearance;
  level: ThemeContrastLevel;
}

/** The theme mode from the stored `themePreference`. */
export function themeModeOf(themePreference: string | undefined): ThemeMode {
  if (themePreference === "orvlet-light" || themePreference === "light") return "light";
  if (themePreference === "orvlet-dim" || themePreference === "dim") return "dim";
  if (themePreference === "orvlet-dark" || themePreference === "dark") return "dark";
  return "system";
}

/**
 * The slot in use on this device: System follows the OS appearance and contrast setting. Mode and
 * contrast move within the chosen theme family; the family (the color theme) does not change.
 */
export function resolveThemeSlot(
  mode: ThemeMode,
  contrast: ContrastPreference,
  system: { prefersDark: boolean; prefersMoreContrast: boolean; preferDimForSystemDark?: boolean },
): ThemeSlot {
  const appearance: ThemeAppearance =
    mode === "system"
      ? system.prefersDark
        ? system.preferDimForSystemDark
          ? "dim"
          : "dark"
        : "light"
      : mode;
  const high = contrast === "increased" || (contrast === "system" && system.prefersMoreContrast);
  return { appearance, level: high ? "high" : "default" };
}

export function themeSlotKey(slot: ThemeSlot): ThemeSlotKey {
  return `${slot.appearance}-${slot.level}` as ThemeSlotKey;
}

/** The color theme in use for a slot: its own configured theme, else the chosen family. */
export function effectiveColorTheme(
  preferences: Pick<AppearancePreferences, "colorTheme" | "slotThemes"> & { autoSeasonalThemes?: boolean },
  slot: ThemeSlot,
  now?: Date,
): ColorThemeId {
  // Only an enabled switch lets the date override the user's choice (specs/themes.md).
  if (preferences.autoSeasonalThemes === true && now) return seasonalThemeForDate(now);
  return preferences.slotThemes?.[themeSlotKey(slot)] ?? preferences.colorTheme;
}

export interface ResolvedCodeThemeSelection {
  themeId: ColorThemeId;
  appearance: ThemeAppearance;
  isIndependent: boolean;
}

/** Resolves the independent or app-matched Code theme and appearance for coding/diff surfaces. */
export function effectiveCodeTheme(
  preferences: Pick<
    AppearancePreferences,
    "colorTheme" | "slotThemes" | "autoSeasonalThemes" | "codeTheme" | "codeThemeAppearance" | "customTheme"
  >,
  slot: ThemeSlot,
  now?: Date,
): ResolvedCodeThemeSelection {
  const appTheme = effectiveColorTheme(preferences, slot, now);
  const customReady = preferences.customTheme !== undefined;
  const hasExplicitTheme =
    preferences.codeTheme !== undefined &&
    preferences.codeTheme !== CODE_THEME_MATCH_APP &&
    (preferences.codeTheme !== "custom" || customReady);
  const themeId: ColorThemeId = hasExplicitTheme ? (preferences.codeTheme as ColorThemeId) : appTheme;
  const hasExplicitAppearance =
    preferences.codeThemeAppearance !== undefined && preferences.codeThemeAppearance !== "match-app";
  const appearance: ThemeAppearance = hasExplicitAppearance
    ? (preferences.codeThemeAppearance as ThemeAppearance)
    : slot.appearance;
  return {
    themeId,
    appearance,
    isIndependent: hasExplicitTheme || hasExplicitAppearance,
  };
}

/** "Dark, high contrast" / "Dim, default contrast" for the Current on this device row. */
export function describeThemeSlot(slot: ThemeSlot): string {
  const label = slot.appearance === "dark" ? "Dark" : slot.appearance === "dim" ? "Dim" : "Light";
  return `${label}, ${slot.level === "high" ? "high contrast" : "default contrast"}`;
}
