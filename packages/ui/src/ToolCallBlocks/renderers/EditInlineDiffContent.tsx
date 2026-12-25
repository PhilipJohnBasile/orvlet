import { lazy, memo, Suspense, useMemo, useState } from "react";
import type { BundledTheme } from "@orvlet/shared/native-syntax";
import {
  buildHighlightedLightweightDiffCode,
  getHighlightedLightweightDiffLine,
  HighlightedLightweightDiffPreview,
} from "@/components/ui/highlighted-lightweight-diff-preview.js";
import { inferCodeLanguage, type PatchCodeViewerSource } from "@/lib/codeViewer.js";
import { getPlainTextPatchPreviewLines } from "@/lib/patchDiffPreview.js";
import type { CodePreviewSettings } from "@/lib/codePreviewSettings.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import type { Theme } from "@/useTheme.js";
import { cn } from "@/components/lib/utils.js";
import { readSafeLocalStorage, writeSafeLocalStorage } from "@/lib/browserEnvironment.js";

// The split layout loads CodeMirror's merge view only when chosen (specs/native-desktop-edges.md).
const InlineSplitDiff = lazy(() => import("@/ToolCallBlocks/renderers/InlineSplitDiff.js"));
const INLINE_DIFF_STYLE_KEY = "orvlet-inline-diff-style";
type InlineDiffStyle = "unified" | "split";

function readInlineDiffStyle(): InlineDiffStyle {
  try {
    return readSafeLocalStorage(INLINE_DIFF_STYLE_KEY) === "split" ? "split" : "unified";
  } catch {
    return "unified";
  }
}

export {
  buildHighlightedLightweightDiffCode as buildInlineDiffHighlightCode,
  getHighlightedLightweightDiffLine as getInlineDiffHighlightLine,
};

function resolveInlineDiffHighlightTheme(
  theme: Theme | undefined,
  codePreviewSettings: CodePreviewSettings,
): BundledTheme {
  if (theme === "system") {
    if (typeof window !== "undefined") {
      return window.matchMedia("(prefers-color-scheme: dark)").matches
        ? codePreviewSettings.darkTheme
        : codePreviewSettings.lightTheme;
    }

    return codePreviewSettings.lightTheme;
  }

  return theme === "dark" || theme === "orvlet-dark" || theme === "dim" || theme === "orvlet-dim"
    ? codePreviewSettings.darkTheme
    : codePreviewSettings.lightTheme;
}

export const EditInlineDiffContent = memo(function EditInlineDiffContent({
  preview,
  theme = "system",
  codePreviewSettings = DEFAULT_CODE_PREVIEW_SETTINGS,
}: {
  preview: PatchCodeViewerSource;
  /**
   * Theme state storage decision: decides the diff highlighting light/dark theme.
   * Passed in by the caller (an entry at the bottom of tool call rendering); default "system" follows the operating system.
   */
  theme?: Theme;
  /** Preview code setup (storage and closing are separate: passed in by the caller, and the reference must be kept stable). */
  codePreviewSettings?: CodePreviewSettings;
}) {
  const previewLines = useMemo(() => getPlainTextPatchPreviewLines(preview.patch), [preview.patch]);
  const highlightLanguage = useMemo(
    () => inferCodeLanguage(preview.path ?? preview.title, preview.patch),
    [preview.patch, preview.path, preview.title],
  );
  const highlightTheme = useMemo(
    () => resolveInlineDiffHighlightTheme(theme, codePreviewSettings),
    [codePreviewSettings, theme],
  );
  const [diffStyle, setDiffStyle] = useState<InlineDiffStyle>(readInlineDiffStyle);
  const chooseStyle = (next: InlineDiffStyle) => {
    setDiffStyle(next);
    writeSafeLocalStorage(INLINE_DIFF_STYLE_KEY, next);
  };

  return (
    <div className="space-y-1">
      <div className="flex justify-end gap-0.5" role="group" aria-label="Diff layout">
        {(["unified", "split"] as const).map((style) => (
          <button
            key={style}
            type="button"
            aria-pressed={diffStyle === style}
            data-testid={`inline-diff-style-${style}`}
            className={cn(
              "rounded-md px-1.5 text-ui-sm",
              diffStyle === style ? "bg-surface text-foreground" : "text-foreground-subtle hover:text-foreground",
            )}
            onClick={() => chooseStyle(style)}
          >
            {style === "unified" ? "Unified" : "Split"}
          </button>
        ))}
      </div>
      <div
        className="mb-2 max-h-60 overflow-auto rounded-xl border border-border bg-card"
        data-inline-diff-preview
        data-inline-diff-style={diffStyle}
      >
        {diffStyle === "split" ? (
          <Suspense fallback={<div className="p-2 text-ui-sm text-foreground-subtle">Loading the split view…</div>}>
            <InlineSplitDiff patch={preview.patch} fontSizePx={codePreviewSettings.fontSizePx} />
          </Suspense>
        ) : (
          <>
            {/* Mounting the union diff directly at startup is expensive, and Shadow DOM rendering on the main thread adds up.
            This causes a long delay after the click starts. Here the first render only produces lightweight hunk text, which again incurs excess Shiki tokens;
            only plain text is kept in the diff session, permanently losing language support. */}
            <HighlightedLightweightDiffPreview
              className="h-full bg-card"
              codePreviewSettings={codePreviewSettings}
              data-inline-diff-highlight-language={highlightLanguage}
              data-inline-diff-highlight-theme={highlightTheme}
              language={highlightLanguage}
              lines={previewLines}
              path={preview.path ?? preview.title}
              theme={highlightTheme}
            />
          </>
        )}
      </div>
    </div>
  );
});
EditInlineDiffContent.displayName = "EditInlineDiffContent";
