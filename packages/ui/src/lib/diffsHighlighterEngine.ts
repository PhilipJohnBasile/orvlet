import type { HighlighterTypes } from "@pierre/diffs";
import type { WorkerInitializationRenderOptions } from "@pierre/diffs/react";
import type { BundledTheme } from "@orvlet/shared/native-syntax";
import type { CodeHighlightTheme } from "@/lib/orvletShikiTheme.js";

/**
 * @pierre/diffs uses shiki's JavaScript engine (`shiki-js`) by default. That engine translates TextMate
 * grammars into giant language RegExps and permanently keeps them in an engine-level cache; V8 compiles the executed rules into native
 * code space. Double-byte text (Chinese comments, etc.) also gets its own compiled copy. The main window and four diff workers share the same
 * 256MB code space. After running for a long time, it fills up with these rules, triggering a V8 renderer OOM
 * (CALL_AND_RETRY_LAST, old-space still has a lot of free code cage space: "ran out of reservation").
 * The oniguruma WASM engine lives in wasm linear memory, not V8 code space, and implements TextMate language references.
 */
export const DIFFS_PREFERRED_HIGHLIGHTER: HighlighterTypes = "shiki-wasm";

interface DiffsHighlighterThemeSettings {
  lightTheme: CodeHighlightTheme;
  darkTheme: CodeHighlightTheme;
}

/** diff worker pool initialization parameters; the main thread and workers must use the same engine choice. */
export function createDiffsWorkerHighlighterOptions(
  settings: DiffsHighlighterThemeSettings,
): WorkerInitializationRenderOptions {
  return {
    theme: {
      light: settings.lightTheme as BundledTheme,
      dark: settings.darkTheme as BundledTheme,
    },
    // Calculating word diffs for different patches would additionally occupy the main thread; first follow the library default reference value,
    // Follow-up can be added separately on top of the slow logs, avoiding a change that would make the returned highlight information suddenly disappear.
    lineDiffType: "char",
    maxLineDiffLength: 1_000,
    tokenizeMaxLineLength: 1_000,
    useTokenTransformer: false,
    preferredHighlighter: DIFFS_PREFERRED_HIGHLIGHTER,
  };
}
