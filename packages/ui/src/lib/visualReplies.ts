// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3187 + WS-1C (specs/visual-replies.md): the page an agent published with `publish_html_page`
// or `html_render`, plus diagnostics from `html_preview`. Pure parsing, live Orvlet theme reading,
// remembered measured heights, and in-memory tab hand-over; the stored page text stays in the task
// transcript and is deleted with the task.
import {
  HTML_PREVIEW_TOOL_NAME,
  HTML_RENDER_TOOL_NAME,
  PUBLISH_HTML_PAGE_TOOL_NAME,
  VISUAL_REPLY_DEFAULT_HEIGHT,
  VISUAL_REPLY_MAX_HEIGHT,
  VISUAL_REPLY_MIN_HEIGHT,
  blankInertHtmlMarkup,
  clampVisualReplyHeight,
  defaultVisualReplyTheme,
  extractHtmlInlineImages,
  injectVisualReplyThemeHead,
  isSafeVisualReplyImageSrc,
  isVisualReplyPreviewToolName,
  isVisualReplyPublishToolName,
  truncateVisualReplyLabel,
  visualReplyFileName,
  type VisualReplyAppearance,
  type VisualReplyConsoleMessage,
  type VisualReplyInlineImage,
  type VisualReplyPlacement,
  type VisualReplyTheme,
} from "@orvlet/shared/visual-replies";
export {
  buildWebSandboxVisualReplyHtml,
  prepareVisualReplyDocumentHtml,
  resolveVisualReplyOpenImageGallery,
  withVisualReplyLinkBridge,
} from "./visualReplyDocument.js";

export {
  HTML_PREVIEW_TOOL_NAME,
  HTML_RENDER_TOOL_NAME,
  PUBLISH_HTML_PAGE_TOOL_NAME,
  VISUAL_REPLY_DEFAULT_HEIGHT,
  VISUAL_REPLY_MAX_HEIGHT,
  VISUAL_REPLY_MIN_HEIGHT,
  blankInertHtmlMarkup,
  clampVisualReplyHeight,
  defaultVisualReplyTheme,
  extractHtmlInlineImages,
  injectVisualReplyThemeHead,
  isSafeVisualReplyImageSrc,
  isVisualReplyPreviewToolName,
  isVisualReplyPublishToolName,
  truncateVisualReplyLabel,
  visualReplyFileName,
  type VisualReplyAppearance,
  type VisualReplyConsoleMessage,
  type VisualReplyInlineImage,
  type VisualReplyPlacement,
  type VisualReplyTheme,
};

export interface VisualReplyPage {
  title: string;
  html: string;
  bytes: number;
  embeddedImages: number;
  skippedImages: Array<{ src: string; reason: string }>;
  missingImages: string[];
  height?: number;
  placement: VisualReplyPlacement;
}

export interface VisualReplyPreviewSummary {
  width: number;
  appearance: VisualReplyAppearance;
  contentHeight: number;
  capturedHeight: number;
  consoleMessages: VisualReplyConsoleMessage[];
  missingImages: string[];
  skippedImages: Array<{ src: string; reason: string }>;
}

export function isPublishHtmlPageToolCall(toolCall: { toolName?: string; kind?: string }): boolean {
  return isVisualReplyPublishToolName(toolCall.toolName ?? toolCall.kind);
}

export function isPreviewHtmlPageToolCall(toolCall: { toolName?: string; kind?: string }): boolean {
  return isVisualReplyPreviewToolName(toolCall.toolName ?? toolCall.kind);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseJsonRecord(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainRecord(parsed)) return parsed;
    } catch {
      // Fall through to envelope markers below.
    }
  }
  const commandMarker = "\nCommand output:\n";
  const markerIndex = trimmed.indexOf(commandMarker);
  if (markerIndex >= 0) {
    const tail = trimmed.slice(markerIndex + commandMarker.length).trim();
    if (tail.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(tail);
        if (isPlainRecord(parsed)) return parsed;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function unwrapToolOutputRecord(output: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 4 || output === null || output === undefined) return null;
  if (typeof output === "string") {
    const parsed = tryParseJsonRecord(output);
    return parsed ? unwrapToolOutputRecord(parsed, depth + 1) : null;
  }
  if (!isPlainRecord(output)) return null;
  if (typeof output.status === "string") return output;

  if (output.structuredContent !== undefined) {
    const nested = unwrapToolOutputRecord(output.structuredContent, depth + 1);
    if (nested) return nested;
  }
  if (typeof output.text === "string") {
    const nested = unwrapToolOutputRecord(output.text, depth + 1);
    if (nested) return nested;
  }
  if (Array.isArray(output.content)) {
    for (const block of output.content) {
      if (!isPlainRecord(block)) continue;
      if (typeof block.text === "string") {
        const nested = unwrapToolOutputRecord(block.text, depth + 1);
        if (nested) return nested;
      }
    }
  }
  if (output.result !== undefined) {
    const nested = unwrapToolOutputRecord(output.result, depth + 1);
    if (nested) return nested;
  }
  return output;
}

function parseSkippedImages(raw: unknown): Array<{ src: string; reason: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const entry = item as Record<string, unknown> | null;
    return entry && typeof entry.src === "string"
      ? [{ src: entry.src, reason: typeof entry.reason === "string" ? entry.reason : "" }]
      : [];
  });
}

export function parseVisualReplyPage(output: unknown): VisualReplyPage | null {
  const record = unwrapToolOutputRecord(output);
  if (!record) return null;
  if (record.status !== "published" || typeof record.html !== "string" || record.html.length === 0) return null;
  const skipped = parseSkippedImages(record.skippedImages);
  const missingImages = Array.isArray(record.missingImages)
    ? record.missingImages.filter((item): item is string => typeof item === "string")
    : [];
  const rawHeight =
    typeof record.height === "number" && Number.isFinite(record.height)
      ? clampVisualReplyHeight(record.height)
      : undefined;
  const placement: VisualReplyPlacement = record.placement === "pane" ? "pane" : "inline";
  return {
    title: typeof record.title === "string" && record.title.trim() ? record.title.trim().slice(0, 120) : "Visual reply",
    html: record.html,
    bytes: typeof record.bytes === "number" ? record.bytes : record.html.length,
    embeddedImages: typeof record.embeddedImages === "number" ? record.embeddedImages : 0,
    skippedImages: skipped,
    missingImages,
    ...(rawHeight !== undefined ? { height: rawHeight } : {}),
    placement,
  };
}

export function parseVisualReplyPreview(output: unknown): VisualReplyPreviewSummary | null {
  const record = unwrapToolOutputRecord(output);
  if (!record || record.status !== "previewed") return null;
  const width = typeof record.width === "number" && Number.isFinite(record.width) ? Math.round(record.width) : 728;
  const appearance: VisualReplyAppearance = record.appearance === "light" ? "light" : "dark";
  const contentHeight =
    typeof record.contentHeight === "number" && Number.isFinite(record.contentHeight) ? Math.round(record.contentHeight) : 0;
  const capturedHeight =
    typeof record.capturedHeight === "number" && Number.isFinite(record.capturedHeight) ? Math.round(record.capturedHeight) : 0;
  const consoleMessages: VisualReplyConsoleMessage[] = Array.isArray(record.consoleMessages)
    ? record.consoleMessages.flatMap((entry) => {
        const item = entry as Record<string, unknown> | null;
        if (!item || typeof item.text !== "string") return [];
        const level =
          item.level === "error" || item.level === "warning" || item.level === "info" ? item.level : "log";
        return [{ level, text: item.text }];
      })
    : [];
  const missingImages = Array.isArray(record.missingImages)
    ? record.missingImages.filter((item): item is string => typeof item === "string")
    : [];
  return {
    width,
    appearance,
    contentHeight,
    capturedHeight,
    consoleMessages,
    missingImages,
    skippedImages: parseSkippedImages(record.skippedImages),
  };
}

/** True for completed inline `publish_html_page` / `html_render` tool rows pinned above the reply. */
export function isInlineVisualReplyToolRow(row: {
  kind?: string;
  toolName?: string;
  status?: string;
  output?: { text?: string } | string | null;
}): boolean {
  if (row.kind !== "toolCall") return false;
  if (!isVisualReplyPublishToolName(row.toolName)) return false;
  if (row.status !== "success") return false;
  const page = parseVisualReplyPage(row.output);
  return page !== null && page.placement !== "pane";
}

const HOST_CSS_TOKEN_FALLBACKS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["--background", ["--color-background"]],
  ["--foreground", ["--color-foreground"]],
  ["--muted", ["--color-muted", "--color-surface"]],
  ["--muted-foreground", ["--color-muted-foreground", "--color-foreground-subtle"]],
  ["--card", ["--color-card"]],
  ["--card-foreground", ["--color-card-foreground", "--color-foreground"]],
  ["--popover", ["--color-popover", "--color-card"]],
  ["--popover-foreground", ["--color-popover-foreground", "--color-foreground"]],
  ["--secondary", ["--color-secondary", "--color-surface"]],
  ["--secondary-foreground", ["--color-secondary-foreground", "--color-foreground"]],
  ["--border", ["--color-border"]],
  ["--input", ["--color-input", "--color-card"]],
  ["--ring", ["--color-ring", "--color-primary"]],
  ["--primary", ["--color-primary"]],
  ["--primary-foreground", ["--color-primary-foreground"]],
  ["--accent", ["--color-accent", "--color-primary"]],
  ["--accent-foreground", ["--color-accent-foreground", "--color-primary-foreground"]],
  ["--accent-surface", ["--color-accent-surface", "--color-accent-subtle"]],
  ["--accent-surface-foreground", ["--color-accent-surface-foreground", "--color-primary"]],
  ["--destructive", ["--color-destructive"]],
  ["--destructive-foreground", ["--color-destructive-foreground"]],
  ["--destructive-surface", ["--color-destructive-surface"]],
  ["--warning", ["--color-warning"]],
  ["--warning-foreground", ["--color-warning-foreground"]],
  ["--warning-surface", ["--color-warning-surface"]],
  ["--success", ["--color-success"]],
  ["--success-foreground", ["--color-success-foreground"]],
  ["--info", ["--color-info"]],
  ["--info-foreground", ["--color-info-foreground"]],
  ["--code-background", ["--color-surface", "--color-muted"]],
  ["--code-foreground", ["--color-foreground"]],
  ["--chart-1", ["--color-usage-chart-1"]],
  ["--chart-2", ["--color-usage-chart-2"]],
  ["--chart-3", ["--color-usage-chart-3"]],
  ["--chart-4", ["--color-usage-chart-4"]],
  ["--chart-5", ["--color-usage-chart-5"]],
  ["--chart-6", ["--color-usage-chart-6"]],
  ["--radius", ["--control-radius", "--radius"]],
  ["--font-sans", ["--font-sans"]],
  ["--font-mono", ["--font-mono"]],
];

/** Reads active Orvlet CSS theme variables from the root document, falling back to Clean presets. */
export function readLiveVisualReplyTheme(): VisualReplyTheme {
  const root = typeof document !== "undefined" ? document.documentElement : null;
  const appearance: VisualReplyAppearance = root?.classList.contains("dark") ? "dark" : "light";
  const preset = defaultVisualReplyTheme(appearance);
  if (!root || typeof getComputedStyle !== "function") return preset;
  const computed = getComputedStyle(root);
  const variables: Record<string, string> = { ...preset.variables };
  for (const [targetVar, sourceVars] of HOST_CSS_TOKEN_FALLBACKS) {
    for (const sourceVar of sourceVars) {
      const value = computed.getPropertyValue(sourceVar).trim();
      if (value) {
        variables[targetVar] = value;
        break;
      }
    }
  }
  return { appearance, variables };
}

const pages = new Map<string, VisualReplyPage>();
const measuredHeights = new Map<string, number>();
const MAX_MEASURED_HEIGHT_ENTRIES = 200;

/** Remembers a page for its tab; keyed by the task and the tool call. */
export function rememberVisualReplyPage(taskId: string, toolCallId: string, page: VisualReplyPage): void {
  const key = `${taskId}\u0000${toolCallId}`;
  pages.delete(key);
  pages.set(key, page);
  if (pages.size > 50) pages.delete(pages.keys().next().value as string);
}

export function recallVisualReplyPage(taskId: string, toolCallId: string): VisualReplyPage | null {
  return pages.get(`${taskId}\u0000${toolCallId}`) ?? null;
}

/** Remembers the latest measured content height across remounts (bounded LRU). */
export function rememberVisualReplyMeasuredHeight(
  taskId: string,
  toolCallId: string,
  height: number,
): void {
  if (!Number.isFinite(height) || height <= 0) return;
  const key = `${taskId}\u0000${toolCallId}`;
  measuredHeights.delete(key);
  measuredHeights.set(key, clampVisualReplyHeight(height));
  if (measuredHeights.size > MAX_MEASURED_HEIGHT_ENTRIES) {
    measuredHeights.delete(measuredHeights.keys().next().value as string);
  }
}

export function recallVisualReplyMeasuredHeight(taskId: string, toolCallId: string): number | null {
  const key = `${taskId}\u0000${toolCallId}`;
  const value = measuredHeights.get(key);
  if (value === undefined) return null;
  measuredHeights.delete(key);
  measuredHeights.set(key, value);
  return value;
}

/**
 * Row 3212: deleting a task removes the in-memory pages and remembered heights its tool cards
 * handed to open tabs, so a later task id cannot recall a deleted task's page and the maps do not
 * outlive their task. The stored page text goes with the task's transcript. Returns how many pages
 * were removed.
 */
export function forgetVisualReplyPagesForTask(taskId: string): number {
  const prefix = `${taskId}\u0000`;
  let removed = 0;
  for (const key of pages.keys()) {
    if (key.startsWith(prefix)) {
      pages.delete(key);
      removed += 1;
    }
  }
  for (const key of measuredHeights.keys()) {
    if (key.startsWith(prefix)) {
      measuredHeights.delete(key);
    }
  }
  return removed;
}
