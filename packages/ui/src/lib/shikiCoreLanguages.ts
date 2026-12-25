// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import {
  BUILTIN_SYNTAX_THEMES,
  CURATED_LANGUAGE_ENTRIES,
  type LanguageRegistration,
  type ThemeRegistration,
} from "@orvlet/shared/native-syntax";
import { createOrvletShikiTheme, isOrvletShikiTheme, type CodeHighlightTheme } from "./orvletShikiTheme.js";

type LanguageLoader = () => Promise<{ default: LanguageRegistration[] }>;
type ThemeLoader = () => Promise<{ default: ThemeRegistration }>;

const languageIds = new Map<string, string>();
const coreLanguageLoaders = new Map<string, LanguageLoader>();
for (const [id, aliases] of CURATED_LANGUAGE_ENTRIES) {
  coreLanguageLoaders.set(id, async () => ({
    default: [{ name: id, scopeName: `source.${id}`, aliases: [...aliases] }],
  }));
  languageIds.set(id, id);
  for (const alias of aliases) languageIds.set(alias, id);
}

export function getCoreLanguageLoader(language: string): LanguageLoader | undefined {
  return coreLanguageLoaders.get(normalizeCodeLanguage(language));
}

export function normalizeCodeLanguage(language: string): string {
  return languageIds.get(language.trim().toLowerCase()) ?? "text";
}

export function shouldUseSyntaxHighlighting(language: string): boolean {
  const id = normalizeCodeLanguage(language);
  return id !== "text" && id !== "log";
}

const themeLoaders = new Map<string, ThemeLoader>(
  Object.entries(BUILTIN_SYNTAX_THEMES).map(([name, pal]) => [
    name,
    async () => ({
      default: {
        name,
        type: name.includes("light") || name.includes("latte") ? "light" : "dark",
        fg: pal.fg,
        bg: pal.bg,
      },
    }),
  ]),
);

export function isCoreHighlightTheme(theme: CodeHighlightTheme): boolean {
  return isOrvletShikiTheme(theme) || themeLoaders.has(theme);
}

export function loadCoreTheme(theme: CodeHighlightTheme): ThemeRegistration | ThemeLoader {
  if (isOrvletShikiTheme(theme)) return createOrvletShikiTheme(theme);
  const load = themeLoaders.get(theme);
  if (!load) throw new Error(`Unsupported code highlight theme: ${theme}`);
  return load;
}
