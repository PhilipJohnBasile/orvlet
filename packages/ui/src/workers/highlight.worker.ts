// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Off-main-thread Shiki tokenizer for code highlighting (specs/highlight-pipeline.md, row 2837).
import { normalizeCodeLanguage } from "@/lib/shikiCoreLanguages.js";
import { createHighlightWorkerHighlighter } from "@/lib/highlightWorkerHighlighter.js";
import type { CodeHighlightTheme } from "@/lib/orvletShikiTheme.js";

interface HighlightMessage {
  id: number;
  code: string;
  language: string;
  theme: CodeHighlightTheme;
}

const highlighters = new Map<string, ReturnType<typeof createHighlightWorkerHighlighter>>();

self.onmessage = async (event: MessageEvent<HighlightMessage>) => {
  const { id, code, theme } = event.data;
  try {
    const language = normalizeCodeLanguage(event.data.language);
    const key = `${theme}:${language}`;
    let pending = highlighters.get(key);
    if (!pending) {
      pending = createHighlightWorkerHighlighter([language], [theme]);
      highlighters.set(key, pending);
    }
    const highlighter = await pending;
    const result = highlighter.codeToTokens(code, {
      lang: language,
      theme,
    });
    (self as unknown as Worker).postMessage({ id, fg: result.fg ?? "inherit", tokens: result.tokens });
  } catch (error) {
    (self as unknown as Worker).postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
