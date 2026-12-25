"use client";

import type {
  CSSProperties,
  HTMLAttributes,
  KeyboardEvent as ReactKeyboardEvent,
  Ref,
} from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Trash2Icon } from "lucide-react";
import type { FileContents, LineAnnotation, SupportedLanguages } from "@pierre/diffs";
import { File, WorkerPoolContext, type FileOptions } from "@pierre/diffs/react";
import type { BundledTheme } from "@orvlet/shared/native-syntax";

import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import type { CodeCommentPreview, CodeCommentRange } from "@/lib/codeCommentContext.js";
import { isDarkCodePreviewTheme } from "@/lib/codePreviewPreferences.js";
import { DIFFS_PREFERRED_HIGHLIGHTER } from "@/lib/diffsHighlighterEngine.js";
import {
  ORVLET_DIFFS_DARK_THEME,
  ORVLET_DIFFS_LIGHT_THEME,
  type CodeHighlightTheme,
} from "@/lib/orvletShikiTheme.js";
import {
  ensureOrvletDiffsThemesRegistered,
  useActiveCodeThemeState,
} from "@/lib/useActiveCodeTheme.js";
import {
  formatCommandShortcutLabel,
  isAppleKeyboardPlatform,
  type KeyboardShortcutPlatformInfo,
} from "@/lib/keyboardShortcuts.js";
import { useDiffsWorkerPool } from "@/root/DiffsWorkerPoolProvider.js";

export interface CodeCommentLabels {
  addComment: string;
  addCommentTooltip: string;
  commentPlaceholder: string;
  submitComment: string;
  cancelComment: string;
  deleteComment: string;
  commentLine: string;
  commentRange: string;
}

export interface CodeViewerProps extends HTMLAttributes<HTMLDivElement> {
  code: string;
  enableSyntaxHighlighting?: boolean;
  language: string;
  showLineNumbers?: boolean;
  theme?: CodeHighlightTheme;
  /** When true (default), uses Orvlet's active Code theme Mix-and-Match palette when present on `:root`. */
  useOrvletCodeTheme?: boolean;
  wrapLongLines?: boolean;
  fontSizePx?: number;
  firstLineNumber?: number;
  comments?: readonly CodeCommentPreview[];
  topComment?: CodeCommentPreview | null;
  topCommentShowRange?: boolean;
  topCommentNotice?: string;
  focusedRange?: CodeCommentRange | null;
  /**
   * Ordered 1-based line ranges targeted by a file link (mutually exclusive with code-review `focusedRange`).
   * The first range uses `@pierre/diffs`'s native `selectedLines`; remaining ranges inject matching
   * Shadow-DOM selection CSS via `unsafeCSS`. Scrolling centers the full span if it fits or aligns
   * the first focused line to the top otherwise, triggered by `focusRequestId` changes.
   */
  focusedLineRanges?: readonly CodeCommentRange[] | null;
  focusRequestId?: string;
  /**
   * Reported once after scrolling for `focusRequestId` completes so tab-level state can mark the
   * request applied and avoid re-scrolling on remount or content refresh.
   */
  onFocusRequestApplied?: (requestId: string) => void;
  /**
   * Takes a list of line numbers (1-based, same coordinates as `firstLineNumber`): just color the **line numbers** of these lines with the warning color,
   * The code itself does not move. The compile feedback card indicates the line the diagnostic refers to.
   */
  markedLines?: readonly number[];
  enableLineSelection?: boolean;
  enableGutterUtility?: boolean;
  labels?: Partial<CodeCommentLabels>;
  onSubmitCodeComment?: (params: {
    range: CodeCommentRange;
    selectedText: string;
    comment: string;
  }) => void;
  onDeleteCodeComment?: (commentId: string) => void;
  scrollContainerRef?: Ref<HTMLDivElement>;
  /**
   * CSS injected into the viewer's shadow roots without re-rendering the file (for example blame labels on
   * `[data-column-number]`); changing it never rebuilds the highlighted document.
   */
  gutterCss?: string;
  /** Reports the 1-based line under the pointer (null when none), in `firstLineNumber` coordinates. */
  onHoverLine?: (line: number | null) => void;
  /** Reports the visible line range after scrolling and resizing, in `firstLineNumber` coordinates. */
  onVisibleLinesChange?: (range: { startLine: number; endLine: number }) => void;
}

export function resolveCodeViewerColorScheme(theme?: CodeHighlightTheme): "light" | "dark" {
  if (!theme) {
    if (typeof document !== "undefined" && document.documentElement.classList.contains("dark")) {
      return "dark";
    }
    return "light";
  }
  if (theme === ORVLET_DIFFS_DARK_THEME) return "dark";
  if (theme === ORVLET_DIFFS_LIGHT_THEME) return "light";
  return isDarkCodePreviewTheme(theme as BundledTheme) ? "dark" : "light";
}

function setOptionalRefValue<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) {
    return;
  }

  if (typeof ref === "function") {
    ref(value);
    return;
  }

  (ref as { current: T | null }).current = value;
}

type CodeViewerAnnotationMetadata =
  | {
      kind: "comment";
      comment: CodeCommentPreview;
    }
  | {
      kind: "draft";
      range: CodeCommentRange;
    };

interface SelectedLineRange {
  start: number;
  end: number;
}

type CodeViewerStyle = CSSProperties & {
  "--code-comment-add-tooltip"?: string;
  "--diffs-bg"?: string;
  "--diffs-light-bg"?: string;
  "--diffs-dark-bg"?: string;
  "--diffs-font-family"?: string;
  "--diffs-font-size"?: string;
};

const DEFAULT_CODE_COMMENT_LABELS: CodeCommentLabels = {
  addComment: "Add comment",
  addCommentTooltip: "Click or drag to comment",
  commentPlaceholder: "Comment",
  submitComment: "Add comment",
  cancelComment: "Cancel",
  deleteComment: "Delete comment",
  commentLine: "Line {line}",
  commentRange: "Lines {startLine}-{endLine}",
};

const CODE_VIEWER_UNSAFE_CSS = [
  "[data-gutter-utility-slot]{left:auto;right:4px;justify-content:flex-end;align-items:center;}",
  "[data-utility-button]{margin-left:0;margin-right:0;}",
  "@media (hover:hover) and (pointer:fine){",
  "[data-utility-button]::after{content:var(--code-comment-add-tooltip);position:absolute;left:calc(100% + 6px);top:50%;transform:translateY(-50%);max-width:16rem;white-space:nowrap;pointer-events:none;opacity:0;z-index:5;border:1px solid var(--color-border);border-radius:8px;background:var(--color-tooltip);color:var(--color-tooltip-foreground);padding:4px 8px;font-family:var(--diffs-header-font-family,var(--diffs-header-font-fallback));font-size:12px;line-height:16px;box-shadow:0 4px 12px rgb(0 0 0 / 0.14);}",
  "[data-utility-button]:hover::after,[data-utility-button]:focus-visible::after{opacity:1;}",
  "}",
].join("");

/**
 * Line number color. Line numbers are painted by @pierre/diffs inside the Shadow DOM at `[data-column-number="<number>"]`,
 * external classes cannot enter, so they are injected only via unsafeCSS; colors use application tokens (custom properties penetrate the shadow root),
 * and the dark theme follows automatically. Invalid numbers and duplicate values are discarded; an empty collection returns empty.
 */
export function codeViewerMarkedLinesCss(lines: readonly number[] | undefined): string {
  const unique = [...new Set(lines ?? [])].filter((line) => Number.isInteger(line) && line > 0);
  if (unique.length === 0) return "";
  const selector = unique.map((line) => `[data-column-number="${line}"]`).join(",");
  return `${selector}{color:var(--color-warning);}`;
}

/**
 * Maximum number of unique lines injected via `unsafeCSS` for extra file-link highlight ranges
 * beyond the primary `selectedLines` range so Shadow-DOM selector size remains bounded.
 */
export const CODE_VIEWER_EXTRA_SELECTED_LINES_LIMIT = 2000;

/**
 * Normalizes, sorts, and merges overlapping or duplicate 1-based line ranges prior to splitting
 * into native `selectedLines` (primary range) and Shadow-DOM `unsafeCSS` (extra ranges).
 */
export function mergeCodeViewerLineRanges(
  ranges: readonly CodeCommentRange[] | null | undefined,
): CodeCommentRange[] {
  const normalized = (ranges ?? [])
    .filter((range) => Number.isSafeInteger(range.startLine) && Number.isSafeInteger(range.endLine))
    .map((range) => ({
      startLine: Math.max(1, Math.min(range.startLine, range.endLine)),
      endLine: Math.max(range.startLine, range.endLine),
    }))
    .filter((range) => range.endLine >= range.startLine)
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const merged: CodeCommentRange[] = [];
  for (const range of normalized) {
    const previous = merged[merged.length - 1];
    if (previous && range.startLine <= previous.endLine) {
      previous.endLine = Math.max(previous.endLine, range.endLine);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/**
 * Generates `@pierre/diffs` Shadow-DOM selection rules for additional file-link ranges beyond the
 * first range (which uses native `selectedLines`). Mirrors `@pierre/diffs`'s `[data-selected-line]`
 * custom properties so light/dark colors match the primary range automatically, merging overlapping
 * ranges and capping at `CODE_VIEWER_EXTRA_SELECTED_LINES_LIMIT` unique positive lines.
 */
export function codeViewerExtraSelectedLinesCss(
  ranges: readonly CodeCommentRange[] | undefined,
): string {
  const merged = mergeCodeViewerLineRanges(ranges);
  const lines = new Set<number>();
  for (const range of merged) {
    if (lines.size >= CODE_VIEWER_EXTRA_SELECTED_LINES_LIMIT) break;
    for (let line = range.startLine; line <= range.endLine; line += 1) {
      if (lines.size >= CODE_VIEWER_EXTRA_SELECTED_LINES_LIMIT) break;
      lines.add(line);
    }
  }
  if (lines.size === 0) return "";
  const codeSelector = [...lines].map((line) => `[data-line="${line}"]`).join(",");
  const gutterSelector = [...lines].map((line) => `[data-column-number="${line}"]`).join(",");
  const selectedBackground =
    "--diffs-computed-selected-line-bg:light-dark(color-mix(in lab, var(--diffs-computed-diff-line-bg) var(--mix-selection-light), var(--diffs-selection-mix-target)),color-mix(in lab, var(--diffs-computed-diff-line-bg) var(--mix-selection-dark), var(--diffs-selection-mix-target)));--diffs-line-bg:var(--diffs-computed-selected-line-bg,inherit);";
  return [
    `:is(${codeSelector}):not([data-column-number]){--mix-selection-light:82%;--mix-selection-dark:75%;${selectedBackground}}`,
    `:is(${gutterSelector}){--mix-selection-light:75%;--mix-selection-dark:60%;--diffs-selection-mix-target:var(--diffs-bg-selection-number-override,var(--diffs-selection-base));${selectedBackground}color:var(--diffs-selection-number-fg);}`,
  ].join("");
}

function toCssString(value: string) {
  return JSON.stringify(value);
}

function hashCodeViewerContent(code: string): string {
  let hash = 5381;
  for (let index = 0; index < code.length; index += 1) {
    hash = (hash * 33) ^ code.charCodeAt(index);
  }

  return (hash >>> 0).toString(36);
}

function readCodeCommentShortcutPlatformInfo(): KeyboardShortcutPlatformInfo {
  if (typeof navigator === "undefined") {
    return {};
  }

  return {
    platform: navigator.platform,
    userAgent: navigator.userAgent,
  };
}

export function isCodeCommentSubmitShortcut(
  event: Pick<ReactKeyboardEvent<HTMLTextAreaElement>, "ctrlKey" | "key" | "metaKey">,
  platformInfo: KeyboardShortcutPlatformInfo = readCodeCommentShortcutPlatformInfo(),
) {
  if (event.key !== "Enter") {
    return false;
  }

  return isAppleKeyboardPlatform(platformInfo) ? event.metaKey : event.ctrlKey;
}

export function isCodeCommentCancelShortcut(
  event: Pick<ReactKeyboardEvent<HTMLTextAreaElement>, "key">,
) {
  return event.key === "Escape";
}

export function formatCodeCommentSubmitShortcutLabel(platformInfo?: KeyboardShortcutPlatformInfo) {
  return formatCommandShortcutLabel("↵", platformInfo);
}

export function formatCodeCommentCancelShortcutLabel() {
  return "Esc";
}

function patchCodeCommentUtilityButtons(root: ParentNode, label: string) {
  for (const button of root.querySelectorAll<HTMLButtonElement>("button[data-utility-button]")) {
    button.title = label;
    button.setAttribute("aria-label", label);
  }
}

function walkShadowRoots(root: ParentNode, callback: (root: ShadowRoot) => void) {
  for (const element of root.querySelectorAll<HTMLElement>("*")) {
    if (!element.shadowRoot) {
      continue;
    }

    callback(element.shadowRoot);
    walkShadowRoots(element.shadowRoot, callback);
  }
}

export function findCodeViewerLineElement(
  root: ParentNode,
  lineNumber: number,
): HTMLElement | null {
  const target = root.querySelector<HTMLElement>(`[data-line="${lineNumber}"]`);
  if (target) return target;

  for (const element of root.querySelectorAll<HTMLElement>("*")) {
    if (!element.shadowRoot) continue;
    const shadowTarget = findCodeViewerLineElement(element.shadowRoot, lineNumber);
    if (shadowTarget) return shadowTarget;
  }
  return null;
}

export function findCodeViewerCommentElement(
  root: ParentNode,
  commentId: string,
): HTMLElement | null {
  for (const element of root.querySelectorAll<HTMLElement>("[data-code-comment-id]")) {
    if (element.dataset.codeCommentId === commentId) {
      return element;
    }
  }

  for (const element of root.querySelectorAll<HTMLElement>("*")) {
    if (!element.shadowRoot) continue;
    const shadowTarget = findCodeViewerCommentElement(element.shadowRoot, commentId);
    if (shadowTarget) return shadowTarget;
  }
  return null;
}

function createCodeViewerFile(params: {
  code: string;
  enableSyntaxHighlighting: boolean;
  language: string;
  theme?: CodeHighlightTheme;
}): FileContents {
  const lang = params.enableSyntaxHighlighting
    ? (params.language as SupportedLanguages)
    : ("text" as SupportedLanguages);
  const name = params.language ? `preview.${params.language}` : "preview.txt";
  const themeCacheKey = params.theme ?? "auto";

  return {
    name,
    contents: params.code,
    lang,
    // @pierre/diffs It will be file.cacheKey Recycled token; previous key No subject, resulting in the same task within
    // Change app light/dark The time continues to be old, only change task It is recovered only after the rebuilding.
    cacheKey: `${themeCacheKey}:${name}:${lang}:${params.code.length}:${hashCodeViewerContent(params.code)}`,
  };
}

function normalizeRange(range: CodeCommentRange): CodeCommentRange {
  return {
    startLine: Math.min(range.startLine, range.endLine),
    endLine: Math.max(range.startLine, range.endLine),
  };
}

function selectedRangeToCodeCommentRange(
  range: SelectedLineRange,
  firstLineNumber: number,
): CodeCommentRange {
  return normalizeRange({
    startLine: firstLineNumber + range.start - 1,
    endLine: firstLineNumber + range.end - 1,
  });
}

function codeCommentRangeToSelectedRange(
  range: CodeCommentRange,
  firstLineNumber: number,
): SelectedLineRange {
  const normalizedRange = normalizeRange(range);
  return {
    start: normalizedRange.startLine - firstLineNumber + 1,
    end: normalizedRange.endLine - firstLineNumber + 1,
  };
}

function getTextForLineRange(code: string, firstLineNumber: number, range: CodeCommentRange) {
  const lines = code.split("\n");
  const normalizedRange = normalizeRange(range);
  const startIndex = Math.max(normalizedRange.startLine - firstLineNumber, 0);
  const endIndex = Math.min(normalizedRange.endLine - firstLineNumber, lines.length - 1);
  if (startIndex > endIndex) {
    return "";
  }

  return lines.slice(startIndex, endIndex + 1).join("\n");
}

function formatCommentRange(labels: CodeCommentLabels, range: CodeCommentRange) {
  const normalizedRange = normalizeRange(range);
  if (normalizedRange.startLine === normalizedRange.endLine) {
    return labels.commentLine.replaceAll("{line}", String(normalizedRange.startLine));
  }

  return labels.commentRange
    .replaceAll("{startLine}", String(normalizedRange.startLine))
    .replaceAll("{endLine}", String(normalizedRange.endLine));
}

function CommentDraft({
  range,
  labels,
  value,
  onValueChange,
  onSubmit,
  onCancel,
}: {
  range: CodeCommentRange;
  labels: CodeCommentLabels;
  value: string;
  onValueChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const cancelShortcutLabel = formatCodeCommentCancelShortcutLabel();
  const cancelLabel = `${labels.cancelComment} (${cancelShortcutLabel})`;
  const submitShortcutLabel = formatCodeCommentSubmitShortcutLabel();
  const submitLabel = `${labels.submitComment} (${submitShortcutLabel})`;

  useEffect(() => {
    const frameId = requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });

    return () => {
      cancelAnimationFrame(frameId);
    };
  }, []);

  return (
    <div className="m-2 rounded-lg border border-border bg-background p-3 font-sans shadow-sm">
      <div className="mb-2 text-ui-base text-foreground-subtle">
        {formatCommentRange(labels, range)}
      </div>
      <Textarea
        ref={textareaRef}
        value={value}
        onChange={(event) => onValueChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (isCodeCommentSubmitShortcut(event)) {
            event.preventDefault();
            onSubmit();
            return;
          }

          if (!isCodeCommentCancelShortcut(event)) {
            return;
          }

          event.preventDefault();
          onCancel();
        }}
        placeholder={labels.commentPlaceholder}
        className="min-h-16 w-full resize-none rounded-lg border-input-border bg-input text-ui-base text-foreground placeholder:text-foreground-subtlest hover:border-input-border-hover focus-visible:border-input-border-focused focus-visible:bg-input-focused focus-visible:ring-0 md:text-ui-base"
        rows={3}
        autoFocus
      />
      <div className="mt-2 flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          title={cancelLabel}
          aria-label={cancelLabel}
          onClick={onCancel}
        >
          {cancelLabel}
        </Button>
        <Button type="button" title={submitLabel} aria-label={submitLabel} onClick={onSubmit}>
          {submitLabel}
        </Button>
      </div>
    </div>
  );
}

export function CodeCommentAnnotation({
  comment,
  labels,
  onDelete,
  showRange = true,
}: {
  comment: CodeCommentPreview;
  labels: CodeCommentLabels;
  onDelete?: (commentId: string) => void;
  showRange?: boolean;
}) {
  return (
    <div
      data-code-comment-id={comment.id}
      className="m-2 rounded-lg border border-border bg-background p-3 font-sans shadow-sm"
    >
      {showRange ? (
        <div className="mb-2 text-ui-base text-foreground-subtle">
          {formatCommentRange(labels, comment)}
        </div>
      ) : null}
      {comment.comment.trim() ? (
        <div className="whitespace-pre-wrap text-ui-base leading-relaxed text-foreground">
          {comment.comment}
        </div>
      ) : null}
      {onDelete ? (
        <div className="mt-2 flex items-center justify-end">
          <Button
            type="button"
            variant="ghost"
            className="text-foreground-subtle hover:text-foreground"
            title={labels.deleteComment}
            aria-label={labels.deleteComment}
            onClick={() => onDelete(comment.id)}
          >
            <Trash2Icon className="size-4" />
            {labels.deleteComment}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function CodeViewer({
  code,
  enableSyntaxHighlighting = true,
  language,
  showLineNumbers = true,
  theme,
  useOrvletCodeTheme = true,
  wrapLongLines = false,
  fontSizePx = 12,
  firstLineNumber = 1,
  comments = [],
  topComment = null,
  topCommentShowRange = true,
  topCommentNotice,
  focusedRange = null,
  focusedLineRanges = null,
  focusRequestId,
  onFocusRequestApplied,
  markedLines,
  enableLineSelection = false,
  enableGutterUtility = false,
  labels: labelOverrides,
  onSubmitCodeComment,
  onDeleteCodeComment,
  scrollContainerRef,
  gutterCss,
  onHoverLine,
  onVisibleLinesChange,
  className,
  style,
  ...props
}: CodeViewerProps) {
  const viewerRef = useRef<HTMLDivElement>(null);
  const activeCodeTheme = useActiveCodeThemeState();
  const useActiveCode = useOrvletCodeTheme && activeCodeTheme.active;
  const effectiveTheme: CodeHighlightTheme | undefined = useActiveCode
    ? activeCodeTheme.polarity === "light"
      ? ORVLET_DIFFS_LIGHT_THEME
      : ORVLET_DIFFS_DARK_THEME
    : theme;
  if (useActiveCode && enableSyntaxHighlighting) {
    ensureOrvletDiffsThemesRegistered();
  }
  const [activeDraftRange, setActiveDraftRange] = useState<CodeCommentRange | null>(null);
  const [draftText, setDraftText] = useState("");
  const canCreateComment = Boolean(onSubmitCodeComment);
  /* markdown The code blocks are also used CodeViewer. Only close the comment button but keep the line hover,
     It would make read-only still appear to have access to comment interactive; it would reduce the official interactive switch to comment. */
  const canUseCommentLineSelection = canCreateComment && enableLineSelection;
  const canUseCommentGutterUtility = canCreateComment && enableGutterUtility;
  const labels = useMemo(
    () => ({ ...DEFAULT_CODE_COMMENT_LABELS, ...labelOverrides }),
    [labelOverrides],
  );
  const file = useMemo(
    () =>
      createCodeViewerFile({
        code,
        enableSyntaxHighlighting,
        language,
        theme: effectiveTheme,
      }),
    [code, effectiveTheme, enableSyntaxHighlighting, language],
  );
  const lineAnnotations = useMemo<LineAnnotation<CodeViewerAnnotationMetadata>[]>(() => {
    const annotations: LineAnnotation<CodeViewerAnnotationMetadata>[] = [];

    for (const comment of comments) {
      const lineNumber = normalizeRange(comment).endLine - firstLineNumber + 1;
      if (lineNumber < 1) {
        continue;
      }

      annotations.push({
        lineNumber,
        metadata: {
          kind: "comment",
          comment,
        },
      });
    }

    if (canCreateComment && activeDraftRange) {
      annotations.push({
        lineNumber: normalizeRange(activeDraftRange).endLine - firstLineNumber + 1,
        metadata: {
          kind: "draft",
          range: activeDraftRange,
        },
      });
    }

    return annotations;
  }, [activeDraftRange, canCreateComment, comments, firstLineNumber]);
  // Code review uses `focusedRange`; file links use `focusedLineRanges` (merged & deduplicated so
  // native `selectedLines` owns the full first range and extra Shadow-DOM rules never duplicate it).
  const mergedFocusedLineRanges = useMemo(
    () => (focusedRange ? [] : mergeCodeViewerLineRanges(focusedLineRanges)),
    [focusedLineRanges, focusedRange],
  );
  const primaryFocusedStartLine = (focusedRange ?? mergedFocusedLineRanges[0])?.startLine;
  const primaryFocusedEndLine = (focusedRange ?? mergedFocusedLineRanges[0])?.endLine;
  const hasActiveDraft = canCreateComment && activeDraftRange !== null;
  const selectedLines = useMemo(() => {
    if (hasActiveDraft && activeDraftRange) {
      return codeCommentRangeToSelectedRange(activeDraftRange, firstLineNumber);
    }
    return primaryFocusedStartLine !== undefined && primaryFocusedEndLine !== undefined
      ? codeCommentRangeToSelectedRange(
          { startLine: primaryFocusedStartLine, endLine: primaryFocusedEndLine },
          firstLineNumber,
        )
      : null;
  }, [
    activeDraftRange,
    firstLineNumber,
    hasActiveDraft,
    primaryFocusedEndLine,
    primaryFocusedStartLine,
  ]);
  const handleLineSelectionEnd = useCallback(
    (range: SelectedLineRange | null) => {
      if (!canCreateComment || !range) {
        return;
      }

      setActiveDraftRange(selectedRangeToCodeCommentRange(range, firstLineNumber));
      setDraftText("");
    },
    [canCreateComment, firstLineNumber],
  );
  const handleGutterUtilitySelection = useCallback(
    (range: SelectedLineRange) => {
      if (!canCreateComment) {
        return;
      }

      setActiveDraftRange(selectedRangeToCodeCommentRange(range, firstLineNumber));
      setDraftText("");
    },
    [canCreateComment, firstLineNumber],
  );
  const handleSubmitDraft = useCallback(() => {
    if (!activeDraftRange) {
      return;
    }

    const selectedText = getTextForLineRange(code, firstLineNumber, activeDraftRange);
    if (!selectedText.trim()) {
      return;
    }

    onSubmitCodeComment?.({
      range: normalizeRange(activeDraftRange),
      selectedText,
      comment: draftText.trim(),
    });
    setActiveDraftRange(null);
    setDraftText("");
  }, [activeDraftRange, code, draftText, firstLineNumber, onSubmitCodeComment]);
  useEffect(() => {
    if (!canUseCommentGutterUtility || !viewerRef.current) {
      return;
    }

    const root = viewerRef.current;
    const observers: MutationObserver[] = [];
    const observedRoots = new WeakSet<Node>();
    let animationFrame = 0;

    const observeRoot = (target: ParentNode) => {
      if (observedRoots.has(target)) {
        return;
      }

      observedRoots.add(target);
      const observer = new MutationObserver(schedulePatch);
      observer.observe(target, { childList: true, subtree: true });
      observers.push(observer);
    };

    const patch = () => {
      patchCodeCommentUtilityButtons(root, labels.addCommentTooltip);
      walkShadowRoots(root, (shadowRoot) => {
        observeRoot(shadowRoot);
        patchCodeCommentUtilityButtons(shadowRoot, labels.addCommentTooltip);
      });
    };

    function schedulePatch() {
      if (animationFrame) {
        return;
      }

      animationFrame = window.requestAnimationFrame(() => {
        animationFrame = 0;
        patch();
      });
    }

    // @pierre/diffs The Interior gutter button from the inside InteractionManager and produced.
    // Here only adds title/aria-label, Not to take over rendering or pointer Events, avoid disturbance dragging choice multiple lines of comments.
    observeRoot(root);
    patch();
    schedulePatch();

    return () => {
      if (animationFrame) {
        window.cancelAnimationFrame(animationFrame);
      }
      for (const observer of observers) {
        observer.disconnect();
      }
    };
  }, [canUseCommentGutterUtility, labels.addCommentTooltip]);
  const focusedStartLine = primaryFocusedStartLine;
  const focusedEndLine = primaryFocusedEndLine;
  // End of the file-link span (maximum end line across all merged ranges); undefined for code review
  // so code-review comments keep centering the start line.
  const fileLinkSpanEndLine =
    !focusedRange && mergedFocusedLineRanges.length > 0
      ? mergedFocusedLineRanges[mergedFocusedLineRanges.length - 1]!.endLine
      : undefined;
  const onFocusRequestAppliedRef = useRef(onFocusRequestApplied);
  onFocusRequestAppliedRef.current = onFocusRequestApplied;
  // One-shot guard so a single focusRequestId scrolls and notifies at most once even if the
  // document re-renders (e.g. theme change or content refresh) before the caller clears it.
  const lastAppliedFocusRequestIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusRequestId) {
      lastAppliedFocusRequestIdRef.current = null;
      return;
    }
    if (
      lastAppliedFocusRequestIdRef.current === focusRequestId ||
      focusedStartLine === undefined ||
      !viewerRef.current
    ) {
      return;
    }

    let animationFrame = 0;
    let attempts = 0;
    const targetLine = focusedStartLine - firstLineNumber + 1;
    const markFocusApplied = () => {
      lastAppliedFocusRequestIdRef.current = focusRequestId;
      onFocusRequestAppliedRef.current?.(focusRequestId);
    };
    const scrollToFocusedLine = () => {
      const container = viewerRef.current;
      const line = viewerRef.current
        ? findCodeViewerLineElement(viewerRef.current, targetLine)
        : null;
      const comment =
        focusRequestId && viewerRef.current
          ? findCodeViewerCommentElement(viewerRef.current, focusRequestId)
          : null;
      if (container && comment) {
        const containerRect = container.getBoundingClientRect();
        const commentRect = comment.getBoundingClientRect();
        const horizontalScrollLeft = container.scrollLeft;
        const commentBottom = container.scrollTop + commentRect.bottom - containerRect.top;
        // Place the comment card near the bottom of the viewport so both the target line and
        // comment remain visible; mutate only scrollTop to preserve horizontal scroll position.
        container.scrollTop = Math.max(0, commentBottom - container.clientHeight + 12);
        container.scrollLeft = horizontalScrollLeft;
        lastAppliedFocusRequestIdRef.current = focusRequestId;
        return;
      }
      if (container && line && fileLinkSpanEndLine !== undefined) {
        const spanEnd = findCodeViewerLineElement(
          container,
          fileLinkSpanEndLine - firstLineNumber + 1,
        );
        if (spanEnd) {
          const containerRect = container.getBoundingClientRect();
          const lineRect = line.getBoundingClientRect();
          const spanEndRect = spanEnd.getBoundingClientRect();
          const horizontalScrollLeft = container.scrollLeft;
          const spanTop = container.scrollTop + lineRect.top - containerRect.top;
          const spanHeight = spanEndRect.bottom - lineRect.top;
          // Center the full multi-range span when it fits; otherwise align the first line to top.
          container.scrollTop = Math.max(
            0,
            spanHeight <= container.clientHeight
              ? spanTop + spanHeight / 2 - container.clientHeight / 2
              : spanTop,
          );
          container.scrollLeft = horizontalScrollLeft;
          markFocusApplied();
          return;
        }
        if (attempts >= 44) {
          const containerRect = container.getBoundingClientRect();
          const lineRect = line.getBoundingClientRect();
          const horizontalScrollLeft = container.scrollLeft;
          const lineCenter =
            container.scrollTop + lineRect.top - containerRect.top + lineRect.height / 2;
          container.scrollTop = Math.max(0, lineCenter - container.clientHeight / 2);
          container.scrollLeft = horizontalScrollLeft;
          markFocusApplied();
          return;
        }
      } else if (container && line) {
        const containerRect = container.getBoundingClientRect();
        const lineRect = line.getBoundingClientRect();
        const horizontalScrollLeft = container.scrollLeft;
        const lineCenter =
          container.scrollTop + lineRect.top - containerRect.top + lineRect.height / 2;
        container.scrollTop = Math.max(0, lineCenter - container.clientHeight / 2);
        container.scrollLeft = horizontalScrollLeft;
        markFocusApplied();
        return;
      }

      attempts += 1;
      if (attempts < 45) {
        animationFrame = window.requestAnimationFrame(scrollToFocusedLine);
      }
    };

    // @pierre/diffs mounts code lines asynchronously inside Shadow DOM; retry across a short
    // animation-frame window until the target line elements appear.
    animationFrame = window.requestAnimationFrame(scrollToFocusedLine);
    return () => {
      window.cancelAnimationFrame(animationFrame);
    };
  }, [
    file.cacheKey,
    fileLinkSpanEndLine,
    firstLineNumber,
    focusedEndLine,
    focusedStartLine,
    focusRequestId,
  ]);
  useEffect(() => {
    const root = viewerRef.current;
    if (!root) {
      return;
    }
    let animationFrame = 0;
    let attempts = 0;
    const apply = () => {
      let applied = false;
      walkShadowRoots(root, (shadowRoot) => {
        applied = true;
        let styleElement = shadowRoot.querySelector<HTMLStyleElement>("style[data-code-viewer-gutter]");
        if (!gutterCss) {
          styleElement?.remove();
          return;
        }
        if (!styleElement) {
          styleElement = document.createElement("style");
          styleElement.dataset.codeViewerGutter = "";
          shadowRoot.appendChild(styleElement);
        }
        if (styleElement.textContent !== gutterCss) {
          styleElement.textContent = gutterCss;
        }
      });
      attempts += 1;
      // The shadow root appears after @pierre/diffs renders; retry briefly until it exists.
      if (!applied && attempts < 60) {
        animationFrame = window.requestAnimationFrame(apply);
      }
    };
    apply();
    return () => window.cancelAnimationFrame(animationFrame);
  }, [file.cacheKey, gutterCss]);
  useEffect(() => {
    const root = viewerRef.current;
    if (!root || !onHoverLine) {
      return;
    }
    let lastLine: number | null = null;
    const report = (line: number | null) => {
      if (line !== lastLine) {
        lastLine = line;
        onHoverLine(line);
      }
    };
    const handlePointerMove = (event: PointerEvent) => {
      for (const target of event.composedPath()) {
        if (!(target instanceof HTMLElement)) continue;
        const value = target.getAttribute("data-line") ?? target.getAttribute("data-column-number");
        if (value && /^\d+$/.test(value)) {
          report(Number(value) + firstLineNumber - 1);
          return;
        }
      }
    };
    const handlePointerLeave = () => report(null);
    root.addEventListener("pointermove", handlePointerMove);
    root.addEventListener("pointerleave", handlePointerLeave);
    return () => {
      root.removeEventListener("pointermove", handlePointerMove);
      root.removeEventListener("pointerleave", handlePointerLeave);
    };
  }, [firstLineNumber, onHoverLine]);
  useEffect(() => {
    const root = viewerRef.current;
    if (!root || !onVisibleLinesChange) {
      return;
    }
    const lineCount = code.split("\n").length;
    let animationFrame = 0;
    const measure = () => {
      animationFrame = 0;
      const firstLine = findCodeViewerLineElement(root, 1);
      if (!firstLine) {
        animationFrame = window.requestAnimationFrame(measure);
        return;
      }
      const rootRect = root.getBoundingClientRect();
      const lineRect = firstLine.getBoundingClientRect();
      const lineHeight = Math.max(lineRect.height, 1);
      const firstVisible = Math.floor((rootRect.top - lineRect.top) / lineHeight) + 1;
      const lastVisible = Math.ceil((rootRect.bottom - lineRect.top) / lineHeight);
      const startLine = Math.min(Math.max(1, firstVisible), lineCount);
      const endLine = Math.min(Math.max(startLine, lastVisible), lineCount);
      onVisibleLinesChange({
        startLine: startLine + firstLineNumber - 1,
        endLine: endLine + firstLineNumber - 1,
      });
    };
    const schedule = () => {
      if (!animationFrame) animationFrame = window.requestAnimationFrame(measure);
    };
    schedule();
    root.addEventListener("scroll", schedule, { passive: true });
    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    resizeObserver?.observe(root);
    return () => {
      window.cancelAnimationFrame(animationFrame);
      root.removeEventListener("scroll", schedule);
      resizeObserver?.disconnect();
    };
  }, [code, file.cacheKey, firstLineNumber, onVisibleLinesChange]);
  // Depend on CSS strings (content) rather than array references so fresh caller arrays do not rebuild options.
  const markedLinesCss = codeViewerMarkedLinesCss(markedLines);
  // Extra file-link ranges beyond the merged first range; cleared while code review or a draft owns selection.
  const extraSelectedRangesKey =
    focusedRange || hasActiveDraft || mergedFocusedLineRanges.length <= 1
      ? ""
      : JSON.stringify(
          mergedFocusedLineRanges.slice(1).map((range) => ({
            startLine: range.startLine - firstLineNumber + 1,
            endLine: range.endLine - firstLineNumber + 1,
          })),
        );
  const extraSelectedLinesCss = useMemo(
    () =>
      extraSelectedRangesKey
        ? codeViewerExtraSelectedLinesCss(JSON.parse(extraSelectedRangesKey) as CodeCommentRange[])
        : "",
    [extraSelectedRangesKey],
  );
  const options = useMemo<FileOptions<CodeViewerAnnotationMetadata>>(
    () => ({
      disableFileHeader: true,
      disableLineNumbers: !showLineNumbers,
      overflow: wrapLongLines ? "wrap" : "scroll",
      theme: effectiveTheme as BundledTheme | undefined,
      preferredHighlighter: DIFFS_PREFERRED_HIGHLIGHTER,
      enableLineSelection: canUseCommentLineSelection,
      enableGutterUtility: canUseCommentGutterUtility,
      lineHoverHighlight:
        canUseCommentLineSelection || canUseCommentGutterUtility ? "both" : "disabled",
      onLineSelectionEnd: handleLineSelectionEnd,
      // customized renderGutterUtility Only take hover Take it, pull it comment + It will be degraded into single lines.
      // Use of @pierre/diffs of gutter selection Turn back, let the click and pull go the same set range The calculation.
      onGutterUtilityClick: canUseCommentGutterUtility ? handleGutterUtilitySelection : undefined,
      // The Interior comment + The default is placed on the right side of the line number, and the user is easily mixed with the code starting point when it is pulled.
      // Only adjusted Shadow DOM within gutter utility Location, not taken over pointer Evite the damage to multiple tracks range.
      unsafeCSS: CODE_VIEWER_UNSAFE_CSS + markedLinesCss + extraSelectedLinesCss,
    }),
    [
      canUseCommentGutterUtility,
      canUseCommentLineSelection,
      effectiveTheme,
      extraSelectedLinesCss,
      handleGutterUtilitySelection,
      handleLineSelectionEnd,
      markedLinesCss,
      showLineNumbers,
      wrapLongLines,
    ],
  );
  const viewerStyle = useMemo<CodeViewerStyle>(
    () => ({
      // The mobile remote control page may be a dark theme, but the browser system preferences are still bright.
      // @pierre/diffs of token Colour dependency color-scheme/light-dark(), It must follow the code subject expressly specified,
      // otherwise text The code blocks render the dark text of a light-colored topic on a dark card, which looks like the original text is lost.
      colorScheme: resolveCodeViewerColorScheme(effectiveTheme),
      "--diffs-bg": useActiveCode ? "var(--code-bg, var(--color-background))" : "var(--color-background)",
      "--diffs-light-bg": useActiveCode ? "var(--code-bg, var(--color-background))" : "var(--color-background)",
      "--diffs-dark-bg": useActiveCode ? "var(--code-bg, var(--color-background))" : "var(--color-background)",
      // @pierre/diffs in Shadow DOM Use your own width fallback, Windows The Chinese will fall into the Song body.
      // Applications of clear transmission token, let Markdown code block, Preview of documents and inline code Use the same CJK fallback.
      "--diffs-font-family": "var(--font-mono)",
      "--diffs-font-size": `${fontSizePx}px`,
      "--code-comment-add-tooltip": toCssString(
        canUseCommentGutterUtility ? labels.addCommentTooltip : "",
      ),
      ...style,
    }),
    [canUseCommentGutterUtility, effectiveTheme, fontSizePx, labels.addCommentTooltip, style, useActiveCode],
  );
  const assignCodeViewerScrollContainerRef = useCallback(
    (node: HTMLDivElement | null) => {
      viewerRef.current = node;
      setOptionalRefValue(scrollContainerRef, node);
    },
    [scrollContainerRef],
  );

  const workerPool = useDiffsWorkerPool({
    disabled: !enableSyntaxHighlighting,
  });

  return (
    <div
      ref={assignCodeViewerScrollContainerRef}
      className={cn("h-full w-full overflow-auto", className)}
      data-language={language}
      style={viewerStyle}
      {...props}
    >
      {topCommentNotice ? (
        <div data-code-review-target-warning className="px-3 pt-3 text-ui-sm text-warning">
          {topCommentNotice}
        </div>
      ) : null}
      {topComment ? (
        <CodeCommentAnnotation
          comment={topComment}
          labels={labels}
          showRange={topCommentShowRange}
        />
      ) : null}
      <WorkerPoolContext.Provider value={workerPool}>
        <File
          key={file.cacheKey}
          file={file}
          options={options}
          lineAnnotations={lineAnnotations}
          selectedLines={selectedLines}
          className="min-h-full w-full"
          style={viewerStyle}
          renderAnnotation={(annotation) =>
            annotation.metadata.kind === "draft" ? (
              <CommentDraft
                range={annotation.metadata.range}
                labels={labels}
                value={draftText}
                onValueChange={setDraftText}
                onSubmit={handleSubmitDraft}
                onCancel={() => {
                  setActiveDraftRange(null);
                  setDraftText("");
                }}
              />
            ) : (
              <CodeCommentAnnotation
                comment={annotation.metadata.comment}
                labels={labels}
                onDelete={onDeleteCodeComment}
              />
            )
          }
        />
      </WorkerPoolContext.Provider>
    </div>
  );
}
