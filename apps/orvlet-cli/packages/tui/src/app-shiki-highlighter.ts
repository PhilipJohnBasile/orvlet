import path from "node:path";
import {
  resolveBundledLanguage,
  createOrvletHighlighter as createHighlighter,
  type BundledLanguage,
  type BundledTheme,
} from "@orvlet/shared/native-syntax";
import { activeTuiLook, setActiveTuiChromeTheme, type TuiThemeMode } from "./theme/index.js";
import type { TuiSyntaxTheme } from "./app-preferences.js";
import { RETRO90_SHIKI_THEME, RETRO90_SHIKI_THEME_NAME } from "./app-shiki-retro90-theme.js";

const SHIKI_DARK_THEME = "github-dark";
const SHIKI_LIGHT_THEME = "github-light";
const SHIKI_THEMES = [SHIKI_DARK_THEME, SHIKI_LIGHT_THEME] as const;
const HIGHLIGHT_TIMEOUT_MS = 2_500;

const LANGUAGE_BY_FILENAME: Record<string, BundledLanguage> = {
  dockerfile: "docker",
  makefile: "make",
};

const LANGUAGE_BY_EXTENSION: Record<string, BundledLanguage> = {
  cjs: "javascript",
  cts: "typescript",
  h: "c",
  hpp: "cpp",
  htm: "html",
  mjs: "javascript",
  mts: "typescript",
  psm1: "powershell",
  tsx: "tsx",
  jsx: "jsx",
  swift: "swift",
};

export type ShikiHighlightSegment = {
  color?: string;
  fontStyle?: number;
  text: string;
};

type ShikiHighlighter = Awaited<ReturnType<typeof createHighlighter>>;

let highlighterPromise: Promise<ShikiHighlighter> | undefined;
/** The syntax-highlight theme setting (specs/tui.md, "Syntax-highlight theme"). */
let syntaxThemeSetting: TuiSyntaxTheme = "auto";
const syntaxThemeListeners = new Set<() => void>();
const loadedThemes = new Set<string>(SHIKI_THEMES);

export function setTuiSyntaxTheme(theme: TuiSyntaxTheme): void {
  if (theme === syntaxThemeSetting) return;
  syntaxThemeSetting = theme;
  // retro90 is a full chrome theme (specs/tui.md); every other selection restores terminal chrome.
  setActiveTuiChromeTheme(theme === RETRO90_SHIKI_THEME_NAME ? "retro90" : "terminal");
  for (const listener of syntaxThemeListeners) listener();
}

export function getTuiSyntaxTheme(): TuiSyntaxTheme {
  return syntaxThemeSetting;
}

export function subscribeTuiSyntaxTheme(listener: () => void): () => void {
  syntaxThemeListeners.add(listener);
  return () => {
    syntaxThemeListeners.delete(listener);
  };
}

/** A loadable Shiki theme: a bundled name, or Orvlet's own `retro90` registration. */
export type TuiShikiTheme = BundledTheme | typeof RETRO90_SHIKI_THEME_NAME;

/**
 * `auto` follows the terminal's light or dark theme, and is `retro90` under the dark retro look
 * (specs/tui-retro-look.md); any other value is that theme by name.
 */
export function resolveShikiTheme(setting: TuiSyntaxTheme, mode: TuiThemeMode): TuiShikiTheme {
  if (setting !== "auto") return setting;
  const look = activeTuiLook(mode);
  if (look.look === "retro" && look.colored && mode === "dark") return RETRO90_SHIKI_THEME_NAME;
  return shikiThemeForMode(mode);
}
const loadedLanguages = new Set<BundledLanguage>();
const highlightCache = new Map<string, ShikiHighlightSegment[][] | undefined>();

function inferShikiLanguage(filePath: string | undefined): BundledLanguage | undefined {
  if (!filePath) return undefined;
  const basename = path.basename(filePath).toLowerCase();
  const filenameMatch = LANGUAGE_BY_FILENAME[basename];
  if (filenameMatch) return filenameMatch;

  const extension = path.extname(basename).replace(/^\./u, "");
  if (!extension) return undefined;
  return resolveBundledLanguage(LANGUAGE_BY_EXTENSION[extension] ?? extension);
}

export async function highlightShikiCodeLines(input: {
  filePath: string | undefined;
  lines: string[];
  mode: TuiThemeMode;
}): Promise<ShikiHighlightSegment[][] | undefined> {
  const language = inferShikiLanguage(input.filePath);
  if (!language) return undefined;

  const theme = resolveShikiTheme(syntaxThemeSetting, input.mode);
  const cacheKey = `${theme}\0${language}\0${input.lines.join("\n")}`;
  if (highlightCache.has(cacheKey)) return highlightCache.get(cacheKey);

  const highlighted = await withTimeout(
    tokenizeLines({
      language,
      lines: input.lines,
      theme,
    }),
    HIGHLIGHT_TIMEOUT_MS,
  );
  // A timeout on a busy machine is not kept, so the next render of the same lines tries again.
  if (highlighted) highlightCache.set(cacheKey, highlighted);
  return highlighted;
}

async function tokenizeLines(input: {
  language: BundledLanguage;
  lines: string[];
  theme: TuiShikiTheme;
}): Promise<ShikiHighlightSegment[][] | undefined> {
  try {
    const highlighter = await getHighlighter();
    if (!loadedThemes.has(input.theme)) {
      // Named themes are built into @orvlet/shared/native-syntax; retro90 is Orvlet's own registration.
      await highlighter.loadTheme(
        input.theme === RETRO90_SHIKI_THEME_NAME ? RETRO90_SHIKI_THEME : input.theme,
      );
      loadedThemes.add(input.theme);
    }
    if (!loadedLanguages.has(input.language)) {
      await highlighter.loadLanguage(input.language);
      loadedLanguages.add(input.language);
    }

    const result = highlighter.codeToTokens(input.lines.join("\n"), {
      lang: input.language,
      theme: input.theme,
    });
    return padTokenLines(
      result.tokens.map((line) =>
        line.map((token) => ({
          color: token.color,
          fontStyle: token.fontStyle,
          text: token.content,
        })),
      ),
      input.lines.length,
    );
  } catch {
    return undefined;
  }
}

function getHighlighter(): Promise<ShikiHighlighter> {
  highlighterPromise ??= createHighlighter({
    langs: [],
    themes: [...SHIKI_THEMES],
  });
  return highlighterPromise;
}

function shikiThemeForMode(mode: TuiThemeMode): BundledTheme {
  return mode === "light" ? SHIKI_LIGHT_THEME : SHIKI_DARK_THEME;
}

function padTokenLines(
  lines: ShikiHighlightSegment[][],
  expectedLength: number,
): ShikiHighlightSegment[][] {
  if (lines.length >= expectedLength) return lines.slice(0, expectedLength);
  return [...lines, ...Array.from({ length: expectedLength - lines.length }, () => [])];
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
