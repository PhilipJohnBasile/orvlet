import type { ThemedToken } from "@orvlet/shared/native-syntax";
import type { createHighlightWorkerHighlighter } from "./highlightWorkerHighlighter.js";
import { isCoreHighlightTheme, normalizeCodeLanguage, shouldUseSyntaxHighlighting } from "./shikiCoreLanguages.js";
import { BoundedLru, createHighlightDispatcher } from "@/lib/highlightCache.js";
import { createHighlightWorkerRequest, type WorkerLike } from "@/lib/highlightWorkerClient.js";
import type { CodeHighlightTheme } from "@/lib/orvletShikiTheme.js";
import { logger } from "@/logger.js";
import { uiMemoryDiagnosticsRegistry } from "@/lib/memoryDiagnostics.js";

export { shouldUseSyntaxHighlighting };

export interface TokenizedCode {
  tokens: ThemedToken[][];
  fg: string;
  bg: string;
}

const highlighterCache = new Map<string, ReturnType<typeof createHighlightWorkerHighlighter>>();
const tokensCache = new BoundedLru<string, TokenizedCode>();
const subscribers = new Map<string, Set<(result: TokenizedCode) => void>>();
// Memory Diagnostic Calculator: tokensCache It is currently not out, it is in the audit
// renderer The most suspicious point of growth, first put the number in the log.
uiMemoryDiagnosticsRegistry.register("shiki", () => ({
  tokensCache: tokensCache.size,
  tokensCacheChars: tokensCache.weight,
  highlighters: highlighterCache.size,
}));

const getResolvedCodeTheme = (theme?: CodeHighlightTheme): CodeHighlightTheme => {
  if (theme && isCoreHighlightTheme(theme)) {
    return theme;
  }

  if (typeof document !== "undefined" && document.documentElement.classList.contains("dark")) {
    return "github-dark";
  }

  return "github-light";
};

const getCodeTokensCacheKey = (code: string, language: string, theme: CodeHighlightTheme) => {
  const start = code.slice(0, 100);
  const end = code.length > 100 ? code.slice(-100) : "";
  return `${theme}:${language}:${code.length}:${start}:${end}`;
};
const getHighlighter = (language: string, theme: CodeHighlightTheme) => {
  const cacheKey = `${theme}:${language}`;
  const cached = highlighterCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const highlighterPromise = (async () => {
    const { createHighlightWorkerHighlighter } = await import("./highlightWorkerHighlighter.js");
    return createHighlightWorkerHighlighter([language], [theme]);
  })();

  highlighterCache.set(cacheKey, highlighterPromise);
  return highlighterPromise;
};

const createRawCodeTokens = (code: string): TokenizedCode => ({
  bg: "transparent",
  fg: "inherit",
  tokens: code.split("\n").map((line) =>
    line === ""
      ? []
      : [
          {
            color: "inherit",
            content: line,
          } as ThemedToken,
        ],
  ),
});

interface HighlightResult {
  fg?: string;
  tokens: ThemedToken[][];
}

/** In-thread tokenizer: the fallback when the highlight worker is unavailable or fails (specs/highlight-pipeline.md). */
const highlightInThread = async (request: { code: string; language: string; theme: string }): Promise<HighlightResult> => {
  const language = request.language;
  const theme = request.theme as CodeHighlightTheme;
  const highlighter = await getHighlighter(language, theme);
  const result = highlighter.codeToTokens(request.code, {
    lang: language,
    theme,
  });
  return { fg: result.fg, tokens: result.tokens };
};

const highlightDispatcher = createHighlightDispatcher<HighlightResult>(
  typeof Worker === "undefined"
    ? null
    : createHighlightWorkerRequest<HighlightResult>(
        () => new Worker(new URL("../workers/highlight.worker.ts", import.meta.url), { type: "module", name: "orvlet-highlight-worker" }) as unknown as WorkerLike,
      ),
  highlightInThread,
  (error) => logger.warn("[ShikiHighlighter] the highlight worker failed; highlighting in this thread", error),
);

// with a cache of high-light entrance; React The components should only be effect In the call.
export const highlightCode = (
  code: string,
  language: string,
  theme?: CodeHighlightTheme,
  // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-callbacks)
  callback?: (result: TokenizedCode) => void,
): TokenizedCode | null => {
  if (!shouldUseSyntaxHighlighting(language)) {
    // The text/Log code blocks have no graphic high-ranking profits, but will enter during chat stream rendering and history recovery
    // Shiki Received before repair render The stage setState, However, this pure text path may still be
    // CodeViewer withdrawn into React #185; Return directly here raw tokens, Avoid the start of high-light side effects.
    return createRawCodeTokens(code);
  }

  const resolvedTheme = getResolvedCodeTheme(theme);
  const resolvedLanguage = normalizeCodeLanguage(language);
  const tokensCacheKey = getCodeTokensCacheKey(code, resolvedLanguage, resolvedTheme);

  const cached = tokensCache.get(tokensCacheKey);
  if (cached) {
    // Notification is also required during the cache effect, It cannot synchronize setState.
    // A large number of codes will be loaded after the same submission when the history message is recovered; synchronize callback sets cache-hit Become a upgrade,
    // and Streamdown The weight rendering is easy to trigger when overlaping together React #185. Delayed to the micro task and then submitted to the setter.
    if (callback) {
      queueMicrotask(() => callback(cached));
    }
    return cached;
  }

  if (callback) {
    if (!subscribers.has(tokensCacheKey)) {
      subscribers.set(tokensCacheKey, new Set());
    }
    subscribers.get(tokensCacheKey)?.add(callback);
  }

  highlightDispatcher({ code, language: resolvedLanguage, theme: resolvedTheme })
    // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-then)
    .then((result) => {
      const tokenized: TokenizedCode = {
        bg: "transparent",
        fg: result.fg ?? "inherit",
        tokens: result.tokens,
      };

      tokensCache.set(tokensCacheKey, tokenized, code.length);

      const subs = subscribers.get(tokensCacheKey);
      if (subs) {
        for (const sub of subs) {
          sub(tokenized);
        }
      }
      subscribers.delete(tokensCacheKey);
    })
    // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-then), eslint-plugin-promise(prefer-await-to-callbacks)
    .catch((error) => {
      // Shiki loaded or tokenize Failure, the component will remain in high light rawTokens The state.
      logger.error(
        `[ShikiHighlighter] The code failed: language=${resolvedLanguage}, theme=${resolvedTheme}`,
        error,
      );
      subscribers.delete(tokensCacheKey);
    });

  return null;
};
