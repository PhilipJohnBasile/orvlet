"use client";

import type { CSSProperties, HTMLAttributes, ReactNode } from "react";
import { memo, useCallback, useMemo, useRef } from "react";
import { PlusIcon } from "lucide-react";
import type { BundledTheme } from "@orvlet/shared/native-syntax";
import type { DiffLineAnnotation, FileContents, FileDiffOptions } from "@pierre/diffs";
import { MultiFileDiff, PatchDiff, WorkerPoolContext } from "@pierre/diffs/react";

import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { DIFFS_PREFERRED_HIGHLIGHTER } from "@/lib/diffsHighlighterEngine.js";
import { filterWhitespaceOnlyChanges } from "@/lib/diffWhitespace.js";
import { ORVLET_DIFFS_DARK_THEME, ORVLET_DIFFS_LIGHT_THEME } from "@/lib/orvletShikiTheme.js";
import { ensureOrvletDiffsThemesRegistered, useActiveCodeThemeState } from "@/lib/useActiveCodeTheme.js";
import { useDiffsWorkerPool } from "@/root/DiffsWorkerPoolProvider.js";

type DiffViewerStyle = CSSProperties & {
  "--diffs-bg"?: string;
  "--diffs-light-bg"?: string;
  "--diffs-dark-bg"?: string;
  "--diffs-addition-color-override"?: string;
  "--diffs-deletion-color-override"?: string;
  "--diffs-fg-number-override"?: string;
  "--diffs-bg-addition-override"?: string;
  "--diffs-bg-deletion-override"?: string;
  "--diffs-bg-addition-emphasis-override"?: string;
  "--diffs-bg-deletion-emphasis-override"?: string;
  "--diffs-font-family"?: string;
  "--diffs-font-size"?: string;
};

const DIFF_VIEWER_UNSAFE_CSS = `
[data-line-type="change-addition"] [data-diff-span] {
  box-shadow: inset 0 -1px 0 color-mix(in srgb, var(--diffs-addition-base) 55%, transparent);
}
[data-line-type="change-deletion"] [data-diff-span] {
  box-shadow: inset 0 -1px 0 color-mix(in srgb, var(--diffs-deletion-base) 55%, transparent);
}
`;

type DiffViewerPatchInput = {
  patch: string;
  oldFile?: never;
  newFile?: never;
};

type DiffViewerMultiFileInput = {
  patch?: never;
  oldFile: FileContents;
  newFile: FileContents;
};

export type DiffViewerProps = Omit<HTMLAttributes<HTMLDivElement>, "children"> &
  (DiffViewerPatchInput | DiffViewerMultiFileInput) & {
    options?: FileDiffOptions<undefined>;
    disableWorkerPool?: boolean;
    diffClassName?: string;
    fontSizePx?: number;
    lightTheme?: BundledTheme;
    darkTheme?: BundledTheme;
    themeType?: "light" | "dark";
    /** When true (default), honors Orvlet's active Code theme Mix-and-Match palette when applied on `:root`. */
    useOrvletCodeTheme?: boolean;
    selectedLines?: DiffViewerSelectedLineRange | null;
    /** Unified (default) or side by side (specs/native-desktop-edges.md). */
    diffStyle?: "unified" | "split";
    /**
     * Hide changes that only differ in whitespace (all whitespace, like `git diff -w`). Applies to
     * `patch` input; callers that want it pass the patch rather than file contents.
     */
    ignoreWhitespace?: boolean;
    /** Reports the line under the pointer and line-number selections (for the diff line menu). */
    lineTracking?: DiffViewerLineTracking;
    /** Rows rendered below diff lines, such as review findings (specs/change-review.md). */
    lineAnnotations?: DiffLineAnnotation<undefined>[];
    renderAnnotation?: (annotation: DiffLineAnnotation<undefined>) => ReactNode;
  };

export interface DiffViewerHoveredLine {
  lineNumber: number;
  side: "additions" | "deletions";
  text: string;
}

export interface DiffViewerLineTracking {
  onHoverLine: (line: DiffViewerHoveredLine | null) => void;
  onSelectLines: (range: DiffViewerSelectedLineRange | null) => void;
  /** Opens the line-comment composer from the hover `+` gutter trigger (specs/diff-review.md). */
  onGutterComment?: (range: DiffViewerSelectedLineRange) => void;
}

export interface DiffViewerSelectedLineRange {
  start: number;
  end: number;
  side: "additions" | "deletions";
  /** The side the selection ended on, when it differs from `side` (a unified-diff selection across sides). */
  endSide?: "additions" | "deletions";
}

function DiffViewerComponent(props: DiffViewerProps) {
  const rendersPatch = isPatchDiffProps(props);
  const {
    options: optionsOverride,
    disableWorkerPool = false,
    lightTheme,
    darkTheme,
    themeType,
    useOrvletCodeTheme = true,
    diffClassName,
    fontSizePx = 12,
    selectedLines,
    className,
    style,
    diffStyle = "unified",
    ignoreWhitespace = false,
    lineTracking,
    lineAnnotations,
    renderAnnotation,
  } = props;
  const lineTrackingRef = useRef(lineTracking);
  lineTrackingRef.current = lineTracking;
  const tracksLines = Boolean(lineTracking);
  const hasGutterComment = Boolean(lineTracking?.onGutterComment);
  const renderGutterUtility = useCallback(
    (getHoveredLine: () => { lineNumber: number; side: "additions" | "deletions" } | undefined) => (
      <button
        type="button"
        aria-label="Add comment on line"
        title="Add comment on line"
        data-testid="diff-gutter-comment-button"
        className="my-auto flex size-4 cursor-pointer items-center justify-center rounded-sm bg-primary text-primary-foreground shadow-xs transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          const hovered = getHoveredLine();
          if (!hovered) return;
          lineTrackingRef.current?.onGutterComment?.({
            side: hovered.side,
            start: hovered.lineNumber,
            end: hovered.lineNumber,
          });
        }}
      >
        <PlusIcon className="size-3" aria-hidden="true" />
      </button>
    ),
    [],
  );
  const patchInput = rendersPatch ? props.patch : null;
  const filteredPatch = useMemo(
    () =>
      patchInput === null
        ? null
        : ignoreWhitespace
          ? filterWhitespaceOnlyChanges(patchInput)
          : { patch: patchInput, hasChanges: true },
    [ignoreWhitespace, patchInput],
  );
  const activeCodeTheme = useActiveCodeThemeState();
  const useActiveCode = useOrvletCodeTheme && activeCodeTheme.active;
  if (useActiveCode) {
    ensureOrvletDiffsThemesRegistered();
  }
  const effectiveThemeType = useActiveCode ? activeCodeTheme.polarity : themeType;
  const viewerStyle = useMemo<DiffViewerStyle>(
    () => ({
      colorScheme: effectiveThemeType,
      "--diffs-bg": useActiveCode ? "var(--code-bg, var(--color-background))" : "var(--color-background)",
      "--diffs-light-bg": useActiveCode ? "var(--code-bg, var(--color-background))" : "var(--color-background)",
      "--diffs-dark-bg": useActiveCode ? "var(--code-bg, var(--color-background))" : "var(--color-background)",
      "--diffs-fg-number-override": useActiveCode
        ? "var(--code-fg-subtle, var(--color-foreground-subtle))"
        : "var(--color-foreground-subtle)",
      // Calibrated solid mixes prevent inline emphasis from stacking on top of row fills so every
      // syntax token and gutter line number clears >= 4.5:1 WCAG AA with generous headroom in Light, Dim, and Dark.
      "--diffs-bg-addition-override":
        effectiveThemeType === "light"
          ? "color-mix(in srgb, var(--diffs-bg) 95.5%, var(--diffs-addition-base))"
          : "color-mix(in srgb, var(--diffs-bg) 94.5%, var(--diffs-addition-base))",
      "--diffs-bg-deletion-override":
        effectiveThemeType === "light"
          ? "color-mix(in srgb, var(--diffs-bg) 95.5%, var(--diffs-deletion-base))"
          : "color-mix(in srgb, var(--diffs-bg) 94.5%, var(--diffs-deletion-base))",
      "--diffs-bg-addition-emphasis-override":
        effectiveThemeType === "light"
          ? "color-mix(in srgb, var(--diffs-bg) 92%, var(--diffs-addition-base))"
          : "color-mix(in srgb, var(--diffs-bg) 91%, var(--diffs-addition-base))",
      "--diffs-bg-deletion-emphasis-override":
        effectiveThemeType === "light"
          ? "color-mix(in srgb, var(--diffs-bg) 92%, var(--diffs-deletion-base))"
          : "color-mix(in srgb, var(--diffs-bg) 91%, var(--diffs-deletion-base))",
      ...(useActiveCode
        ? {
            "--diffs-addition-color-override": "var(--code-diff-added, var(--color-diff-added, var(--color-success)))",
            "--diffs-deletion-color-override": "var(--code-diff-removed, var(--color-diff-removed, var(--color-destructive)))",
          }
        : {}),
      // The full diff rendered by @pierre/diffs inside the Shadow DOM does not automatically inherit the external font-mono class.
      "--diffs-font-family": "var(--font-mono)",
      "--diffs-font-size": `${fontSizePx}px`,
      ...style,
    }),
    [effectiveThemeType, fontSizePx, style, useActiveCode],
  );
  const options = useMemo<FileDiffOptions<undefined>>(
    () => ({
      diffIndicators: "classic",
      disableFileHeader: true,
      // PatchDiff only patch Local lists, not included in full before/after The content.
      // Use of simple Avoid display that cannot be clicked on.” unmodified lines”; MultiFileDiff Reserve can be initiated with advice.
      hunkSeparators: rendersPatch ? "simple" : "line-info",
      lineDiffType: "word-alt",
      overflow: "scroll",
      unsafeCSS: DIFF_VIEWER_UNSAFE_CSS,
      // @pierre/diffs of code The nodes are Shadow DOM Inside and outside Tailwind class not to be destroyed;
      // They need to cover their interior style unsafeCSS Injection, and only make the smallest cover, not make a large scale style rewrite.
      theme: useActiveCode
        ? {
            light: ORVLET_DIFFS_LIGHT_THEME as BundledTheme,
            dark: ORVLET_DIFFS_DARK_THEME as BundledTheme,
          }
        : lightTheme && darkTheme
          ? {
              light: lightTheme,
              dark: darkTheme,
            }
          : undefined,
      themeType: effectiveThemeType,
      preferredHighlighter: DIFFS_PREFERRED_HIGHLIGHTER,
      diffStyle,
      ...(tracksLines
        ? {
            enableLineSelection: true,
            ...(hasGutterComment ? { enableGutterUtility: true } : {}),
            onLineEnter: (event) =>
              lineTrackingRef.current?.onHoverLine({
                lineNumber: event.lineNumber,
                side: event.annotationSide,
                text: event.lineElement.textContent ?? "",
              }),
            onLineLeave: () => lineTrackingRef.current?.onHoverLine(null),
            onLineSelected: (range) =>
              lineTrackingRef.current?.onSelectLines(
                range
                  ? {
                      start: range.start,
                      end: range.end,
                      side: range.side ?? range.endSide ?? "additions",
                      ...(range.side && range.endSide && range.endSide !== range.side ? { endSide: range.endSide } : {}),
                    }
                  : null,
              ),
          }
        : {}),
      ...optionsOverride,
    }),
    [
      darkTheme,
      diffStyle,
      effectiveThemeType,
      hasGutterComment,
      lightTheme,
      optionsOverride,
      rendersPatch,
      tracksLines,
      useActiveCode,
    ],
  );

  const isWhitespaceOnly = Boolean(filteredPatch && !filteredPatch.hasChanges);
  const workerPool = useDiffsWorkerPool({
    disabled: disableWorkerPool || isWhitespaceOnly,
  });

  const diffNode = isWhitespaceOnly ? (
    <WhitespaceOnlyNotice />
  ) : rendersPatch ? (
    <WorkerPoolContext.Provider value={workerPool}>
      <PatchDiff
        patch={filteredPatch?.patch ?? props.patch}
        options={options}
        {...(lineAnnotations && renderAnnotation ? { lineAnnotations, renderAnnotation } : {})}
        {...(hasGutterComment ? { renderGutterUtility } : {})}
        disableWorkerPool={disableWorkerPool}
        selectedLines={selectedLines}
        className={cn("min-h-full w-full", diffClassName)}
        style={viewerStyle}
      />
    </WorkerPoolContext.Provider>
  ) : (
    <WorkerPoolContext.Provider value={workerPool}>
      <MultiFileDiff
        oldFile={props.oldFile}
        newFile={props.newFile}
        options={options}
        {...(lineAnnotations && renderAnnotation ? { lineAnnotations, renderAnnotation } : {})}
        {...(hasGutterComment ? { renderGutterUtility } : {})}
        disableWorkerPool={disableWorkerPool}
        selectedLines={selectedLines}
        className={cn("min-h-full w-full", diffClassName)}
        style={viewerStyle}
      />
    </WorkerPoolContext.Provider>
  );

  const divProps = rendersPatch ? omitPatchDiffProps(props) : omitMultiFileDiffProps(props);

  return (
    <div
      className={cn("h-full w-full overflow-auto", className)}
      data-diff-viewer=""
      style={viewerStyle}
      {...divProps}
    >
      {diffNode}
    </div>
  );
}

/** Rendered only when whitespace hiding is on (Review pane), which always has the intl provider. */
function WhitespaceOnlyNotice() {
  const { intl } = useOrvletIntl();
  return (
    <div className="px-4 py-3 text-ui-base text-foreground-subtle" data-diff-whitespace-only="">
      {intl.formatMessage({ id: "nativeEdges.diff.onlyWhitespace" })}
    </div>
  );
}

export const DiffViewer = memo(DiffViewerComponent);
DiffViewer.displayName = "DiffViewer";

function isPatchDiffProps(
  props: DiffViewerPatchInput | DiffViewerMultiFileInput,
): props is DiffViewerPatchInput {
  return typeof props.patch === "string";
}

function omitPatchDiffProps({
  patch: _patch,
  options: _options,
  disableWorkerPool: _disableWorkerPool,
  diffClassName: _diffClassName,
  fontSizePx: _fontSizePx,
  lightTheme: _lightTheme,
  darkTheme: _darkTheme,
  themeType: _themeType,
  useOrvletCodeTheme: _useOrvletCodeTheme,
  selectedLines: _selectedLines,
  className: _className,
  style: _style,
  diffStyle: _diffStyle,
  ignoreWhitespace: _ignoreWhitespace,
  lineTracking: _lineTracking,
  lineAnnotations: _lineAnnotations,
  renderAnnotation: _renderAnnotation,
  ...divProps
}: DiffViewerProps & DiffViewerPatchInput) {
  return divProps;
}

function omitMultiFileDiffProps({
  oldFile: _oldFile,
  newFile: _newFile,
  options: _options,
  disableWorkerPool: _disableWorkerPool,
  diffClassName: _diffClassName,
  fontSizePx: _fontSizePx,
  lightTheme: _lightTheme,
  darkTheme: _darkTheme,
  themeType: _themeType,
  useOrvletCodeTheme: _useOrvletCodeTheme,
  selectedLines: _selectedLines,
  className: _className,
  style: _style,
  diffStyle: _diffStyle,
  ignoreWhitespace: _ignoreWhitespace,
  lineTracking: _lineTracking,
  lineAnnotations: _lineAnnotations,
  renderAnnotation: _renderAnnotation,
  ...divProps
}: DiffViewerProps & DiffViewerMultiFileInput) {
  return divProps;
}
