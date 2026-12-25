// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createOrvletHighlighter } from "@orvlet/shared/native-syntax";
import type { CodeHighlightTheme } from "./orvletShikiTheme.js";
import { getCoreLanguageLoader, loadCoreTheme } from "./shikiCoreLanguages.js";

export const HIGHLIGHT_WORKER_REGEX_ENGINE = "orvlet-native";

/** Both worker and in-thread tokenizers use Orvlet's zero-dependency native syntax engine. */
export function createHighlightWorkerHighlighter(
  languages: readonly string[],
  themes: readonly CodeHighlightTheme[],
) {
  const langs = languages.flatMap((language) => getCoreLanguageLoader(language) ?? []);
  return createOrvletHighlighter({
    langs,
    themes: themes.map(loadCoreTheme),
  });
}
