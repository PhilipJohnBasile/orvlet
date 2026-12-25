// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure shared contract for two-stage visual replies (specs/visual-replies.md, row 3187, WS-1C):
// constants, schemas, CSS viewport-height / root-100% guards, image byte verification, and console
// formatting. No Node, Electron or DOM imports.
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";
export {
  HTML_PREVIEW_TOOL_NAME,
  HTML_RENDER_TOOL_NAME,
  PUBLISH_HTML_PAGE_TOOL_NAME,
  VISUAL_REPLY_BASE_CSS,
  VISUAL_REPLY_LAYOUT_GUIDE,
  VISUAL_REPLY_THEME_STYLE_ID,
  blankInertHtmlMarkup,
  defaultVisualReplyTheme,
  extractHtmlInlineImages,
  injectVisualReplyThemeHead,
  isSafeVisualReplyImageSrc,
  isVisualReplyPreviewToolName,
  isVisualReplyPublishToolName,
  sanitizeVisualReplyThemeCss,
  truncateVisualReplyLabel,
  visualReplyFileName,
  type VisualReplyAppearance,
  type VisualReplyInlineImage,
  type VisualReplyTheme,
} from "./visual-reply-theme.js";

export const HTML_PAGE_MAX_CHARS = 512_000;
export const HTML_PAGE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const HTML_PAGE_IMAGES_MAX_TOTAL_BYTES = 6 * 1024 * 1024;
export const HTML_PAGE_MAX_TOTAL_BYTES = 12 * 1024 * 1024;

export const VISUAL_REPLY_MIN_HEIGHT = 80;
export const VISUAL_REPLY_MAX_HEIGHT = 20_000;
export const VISUAL_REPLY_DEFAULT_HEIGHT = 360;
export const VISUAL_REPLY_MAX_TITLE_LENGTH = 200;

export const VISUAL_REPLY_PREVIEW_MIN_WIDTH = 240;
export const VISUAL_REPLY_PREVIEW_MAX_WIDTH = 1_600;
export const VISUAL_REPLY_PREVIEW_DEFAULT_WIDTH = 728;
export const VISUAL_REPLY_PREVIEW_MAX_CAPTURE_HEIGHT = 4_000;

export const VISUAL_REPLY_MAX_CONSOLE_MESSAGES = 20;
export const VISUAL_REPLY_MAX_CONSOLE_TEXT_CHARS = 500;

export const VISUAL_REPLY_PLACEMENTS = ["inline", "pane"] as const;
export type VisualReplyPlacement = (typeof VISUAL_REPLY_PLACEMENTS)[number];
export const visualReplyPlacementSchema = z.enum(VISUAL_REPLY_PLACEMENTS);

export const VISUAL_REPLY_APPEARANCES = ["dark", "light"] as const;
export const visualReplyAppearanceSchema = z.enum(VISUAL_REPLY_APPEARANCES);

export const visualReplyConsoleLevelSchema = z.enum(["log", "info", "warning", "error"]);
export type VisualReplyConsoleLevel = z.infer<typeof visualReplyConsoleLevelSchema>;

export const visualReplyConsoleMessageSchema = z
  .object({ level: visualReplyConsoleLevelSchema, text: z.string() })
  .strict();
export type VisualReplyConsoleMessage = z.infer<typeof visualReplyConsoleMessageSchema>;

export const visualReplySkippedImageSchema = z
  .object({ src: z.string(), reason: z.string() })
  .strict();
export type VisualReplySkippedImage = z.infer<typeof visualReplySkippedImageSchema>;

export function clampVisualReplyHeight(height: number): number {
  if (!Number.isFinite(height)) return VISUAL_REPLY_DEFAULT_HEIGHT;
  return Math.min(VISUAL_REPLY_MAX_HEIGHT, Math.max(VISUAL_REPLY_MIN_HEIGHT, Math.round(height)));
}

export function clampVisualReplyPreviewWidth(width?: number): number {
  if (width === undefined || !Number.isFinite(width)) return VISUAL_REPLY_PREVIEW_DEFAULT_WIDTH;
  return Math.min(VISUAL_REPLY_PREVIEW_MAX_WIDTH, Math.max(VISUAL_REPLY_PREVIEW_MIN_WIDTH, Math.round(width)));
}

// ── File / Document / Image pure validation ──

export const HTML_FILE_EXTENSION_PATTERN = /\.html?$/iu;
const HTML_DOCUMENT_START_PATTERN = /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html)[\s>]/iu;

export function isHtmlDocumentStart(html: string): boolean {
  const normalized = html.startsWith("\ufeff") ? html.slice(1) : html;
  return HTML_DOCUMENT_START_PATTERN.test(normalized);
}

export function isNetworkFilePath(filePath: string): boolean {
  return filePath.startsWith("\\\\") || filePath.startsWith("//");
}

function bytesAscii(bytes: Uint8Array, start: number, end: number): string {
  const limit = Math.min(end, bytes.byteLength);
  let out = "";
  for (let index = start; index < limit; index += 1) out += String.fromCharCode(bytes[index]!);
  return out;
}

function advancePast(text: string, token: string, from: number): number {
  const index = text.indexOf(token, from);
  return index === -1 ? -1 : index + token.length;
}

function advancePastDoctype(text: string, from: number): number {
  let inSubset = false;
  let index = from;
  while (index !== -1 && index < text.length) {
    const ch = text[index];
    if (ch === '"' || ch === "'") index = advancePast(text, ch, index + 1);
    else if (inSubset && text.startsWith("<!--", index)) index = advancePast(text, "-->", index + 4);
    else if (inSubset && text.startsWith("<?", index)) index = advancePast(text, "?>", index + 2);
    else if (ch === ">" && !inSubset) return index + 1;
    else {
      if (ch === "[") inSubset = true;
      else if (ch === "]") inSubset = false;
      index += 1;
    }
  }
  return -1;
}

export function hasSvgRootElement(text: string): boolean {
  let index = text.startsWith("\ufeff") ? 1 : 0;
  while (index !== -1 && index < text.length) {
    while (index < text.length && /\s/u.test(text.charAt(index))) index += 1;
    if (text.startsWith("<?", index)) index = advancePast(text, "?>", index + 2);
    else if (text.startsWith("<!--", index)) index = advancePast(text, "-->", index + 4);
    else if (text.slice(index, index + 9).toLowerCase() === "<!doctype") index = advancePastDoctype(text, index + 9);
    else return /^<svg[ \t\r\n/>]/u.test(text.slice(index, index + 5));
  }
  return false;
}

/** Validates image bytes against magic headers / SVG root syntax so renamed files cannot be inlined. */
export function isValidImageBytes(bytes: Uint8Array, extension: string): boolean {
  if (bytes.byteLength === 0) return false;
  const ext = extension.toLowerCase().replace(/^\./u, "");
  if (ext === "svg") {
    return hasSvgRootElement(new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 4096)));
  }
  const head = bytesAscii(bytes, 0, 12);
  if (ext === "png") return head.startsWith("\x89PNG\r\n\x1a\n");
  if (ext === "jpg" || ext === "jpeg") return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (ext === "gif") return head.startsWith("GIF87a") || head.startsWith("GIF89a");
  if (ext === "webp") return head.startsWith("RIFF") && head.slice(8, 12) === "WEBP";
  if (ext === "bmp") return head.startsWith("BM") && bytes.byteLength >= 14;
  if (ext === "ico") return head.startsWith("\x00\x00\x01\x00");
  if (ext === "avif") return /^ftyp(?:avif|avis|mif1)$/u.test(head.slice(4, 12));
  return false;
}

// ── Viewport height (`vh`) & root `height: 100%` guard ──

export interface ViewportHeightViolation {
  kind: "viewport-unit" | "root-percent-height";
  match: string;
  message: string;
}

const HTML_CSS_SOURCE_PATTERN =
  /<!--[\s\S]*?(?:-->|$)|<style\b[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|<(html|body)\b([^>]*)>|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/giu;
const INLINE_STYLE_ATTR_PATTERN = /\bstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/iu;
const VIEWPORT_HEIGHT_UNIT_PATTERN = /(?<![\w.+/])(?:\d+(?:\.\d+)?|\.\d+)[sld]?vh(?![\w-])/iu;
const PERCENT_HEIGHT_DECLARATION_PATTERN = /(?:^|[;\s{])((?:min-)?height\s*:\s*100(?:\.0+)?%(?:\s*!important)?)/iu;
const ROOT_SELECTOR_SUBJECT_PATTERN = /^(?:html|body|:root)(?=$|[.#:[])/iu;

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?(?:\*\/|$)/gu, " ");
}

function selectorTargetsRoot(selectorList: string): boolean {
  for (const raw of selectorList.split(",")) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("@")) continue;
    const subject = trimmed.split(/[\s>+~]+/u).filter(Boolean).at(-1);
    if (subject && ROOT_SELECTOR_SUBJECT_PATTERN.test(subject)) return true;
  }
  return false;
}

function findRootPercentHeightInStylesheet(rawCss: string): string | null {
  const css = stripCssComments(rawCss);
  let cursor = 0;
  while (cursor < css.length) {
    const open = css.indexOf("{", cursor);
    if (open === -1) break;
    const header = css.slice(cursor, open).trim();
    if (header.startsWith("@") && !header.toLowerCase().startsWith("@keyframes")) {
      cursor = open + 1;
      continue;
    }
    let depth = 1;
    let index = open + 1;
    while (index < css.length && depth > 0) {
      if (css[index] === "{") depth += 1;
      else if (css[index] === "}") depth -= 1;
      index += 1;
    }
    const body = css.slice(open + 1, Math.max(open + 1, index - 1));
    if (!header.startsWith("@") && selectorTargetsRoot(header)) {
      const found = PERCENT_HEIGHT_DECLARATION_PATTERN.exec(body)?.[1];
      if (found) return `${header} { ${found.trim()} }`;
    }
    cursor = index;
  }
  return null;
}

export function findViewportHeightViolation(html: string): ViewportHeightViolation | null {
  for (const match of html.matchAll(HTML_CSS_SOURCE_PATTERN)) {
    const [, styleSheet, rootTag, rootAttrs, dqStyle, sqStyle, uqStyle] = match;
    if (styleSheet !== undefined) {
      const vh = VIEWPORT_HEIGHT_UNIT_PATTERN.exec(stripCssComments(styleSheet))?.[0];
      if (vh) {
        return {
          kind: "viewport-unit",
          match: vh,
          message: `The page uses a viewport height unit (${vh}). Visual-reply frames fit their content height, so viewport height units cause resize loops. Let content set the height or use fixed pixel heights.`,
        };
      }
      const rootPct = findRootPercentHeightInStylesheet(styleSheet);
      if (rootPct) {
        return {
          kind: "root-percent-height",
          match: rootPct,
          message: `The page sets 100% height on html/body (${rootPct}). Visual-reply frames fit their content height, so height: 100% on html or body breaks auto-sizing. Let content set the height or use fixed pixel heights on inner containers.`,
        };
      }
      continue;
    }
    if (rootTag !== undefined && rootAttrs !== undefined) {
      const styleMatch = INLINE_STYLE_ATTR_PATTERN.exec(rootAttrs);
      const inlineCss = styleMatch ? (styleMatch[1] ?? styleMatch[2] ?? styleMatch[3] ?? "") : "";
      if (inlineCss) {
        const cleanInline = stripCssComments(inlineCss);
        const vh = VIEWPORT_HEIGHT_UNIT_PATTERN.exec(cleanInline)?.[0];
        if (vh) {
          return {
            kind: "viewport-unit",
            match: vh,
            message: `The page uses a viewport height unit (${vh}) on <${rootTag.toLowerCase()}>. Let content set the height or use fixed pixel heights.`,
          };
        }
        const pct = PERCENT_HEIGHT_DECLARATION_PATTERN.exec(cleanInline)?.[1];
        if (pct) {
          return {
            kind: "root-percent-height",
            match: `<${rootTag.toLowerCase()} style="${pct.trim()}">`,
            message: `The page sets 100% height on <${rootTag.toLowerCase()}> (${pct.trim()}). Visual-reply frames fit their content height, so height: 100% on html or body breaks auto-sizing. Let content set the height or use fixed pixel heights on inner containers.`,
          };
        }
      }
      continue;
    }
    const inlineCss = dqStyle ?? sqStyle ?? uqStyle;
    if (inlineCss) {
      const vh = VIEWPORT_HEIGHT_UNIT_PATTERN.exec(stripCssComments(inlineCss))?.[0];
      if (vh) {
        return {
          kind: "viewport-unit",
          match: vh,
          message: `The page uses a viewport height unit (${vh}). Visual-reply frames fit their content height, so viewport height units cause resize loops. Let content set the height or use fixed pixel heights.`,
        };
      }
    }
  }
  return null;
}

// ── Console message formatting & clipping ──

const CONSOLE_LEVEL_BY_NAME: Readonly<Record<string, VisualReplyConsoleLevel>> = {
  log: "log",
  debug: "log",
  dir: "log",
  dirxml: "log",
  table: "log",
  trace: "log",
  info: "info",
  warn: "warning",
  warning: "warning",
  error: "error",
  assert: "error",
};

export function normalizeVisualReplyConsoleLevel(level: string | number): VisualReplyConsoleLevel {
  if (typeof level === "number") {
    if (level >= 3) return "error";
    if (level === 2) return "warning";
    if (level === 1) return "info";
    return "log";
  }
  return CONSOLE_LEVEL_BY_NAME[level.trim().toLowerCase()] ?? "log";
}

export function clipVisualReplyConsoleText(
  text: string,
  maxChars = VISUAL_REPLY_MAX_CONSOLE_TEXT_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const last = text.charCodeAt(maxChars - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
  return `${text.slice(0, end)}…`;
}

export function formatVisualReplyConsoleMessages(
  messages: ReadonlyArray<{ level: string | number; text: string }>,
  options?: { maxMessages?: number; maxChars?: number; stripUrlPrefix?: string },
): VisualReplyConsoleMessage[] {
  const maxMessages = options?.maxMessages ?? VISUAL_REPLY_MAX_CONSOLE_MESSAGES;
  const maxChars = options?.maxChars ?? VISUAL_REPLY_MAX_CONSOLE_TEXT_CHARS;
  const result: VisualReplyConsoleMessage[] = [];
  let omitted = 0;
  for (const entry of messages) {
    if (result.length >= maxMessages) {
      omitted += 1;
      continue;
    }
    const rawText = options?.stripUrlPrefix
      ? entry.text.replaceAll(options.stripUrlPrefix, "page.html")
      : entry.text;
    result.push({
      level: normalizeVisualReplyConsoleLevel(entry.level),
      text: clipVisualReplyConsoleText(rawText, maxChars),
    });
  }
  if (omitted > 0) {
    result.push({
      level: "warning",
      text: `${omitted} more console message${omitted === 1 ? "" : "s"} omitted.`,
    });
  }
  return result;
}

// ── Host ↔ Main, Protocol, and MCP Bridge schemas ──

export const htmlPreviewRenderPayloadSchema = z
  .object({
    width: z.number().int().min(VISUAL_REPLY_PREVIEW_MIN_WIDTH).max(VISUAL_REPLY_PREVIEW_MAX_WIDTH),
    appearance: visualReplyAppearanceSchema,
    contentHeight: z.number().int().min(0).max(VISUAL_REPLY_MAX_HEIGHT),
    capturedHeight: z.number().int().min(1).max(VISUAL_REPLY_PREVIEW_MAX_CAPTURE_HEIGHT),
    screenshotPngBase64: z.string().min(1),
    consoleMessages: z.array(visualReplyConsoleMessageSchema),
  })
  .strict();
export type HtmlPreviewRenderPayload = z.infer<typeof htmlPreviewRenderPayloadSchema>;

export const hostHtmlPreviewRequestSchema = z
  .object({
    type: z.literal("html-preview-request"),
    requestId: z.string().uuid(),
    html: z.string().min(1).max(HTML_PAGE_MAX_TOTAL_BYTES),
    width: z.number().int().min(VISUAL_REPLY_PREVIEW_MIN_WIDTH).max(VISUAL_REPLY_PREVIEW_MAX_WIDTH),
    appearance: visualReplyAppearanceSchema,
  })
  .strict();
export type HostHtmlPreviewRequest = z.infer<typeof hostHtmlPreviewRequestSchema>;

export const hostHtmlPreviewResultSchema = z
  .object({
    type: z.literal("html-preview-result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    preview: htmlPreviewRenderPayloadSchema.optional(),
    error: z.string().max(1_000).optional(),
  })
  .strict();
export type HostHtmlPreviewResult = z.infer<typeof hostHtmlPreviewResultSchema>;

export const orvletHtmlPreviewRequestParamsSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    sessionId: z.string().min(1).max(256),
    workspace: orvletWorkspaceRefSchema,
    html: z.string().min(1).max(HTML_PAGE_MAX_TOTAL_BYTES),
    width: z.number().int().min(VISUAL_REPLY_PREVIEW_MIN_WIDTH).max(VISUAL_REPLY_PREVIEW_MAX_WIDTH),
    appearance: visualReplyAppearanceSchema,
  })
  .strict();
export type OrvletHtmlPreviewRequestParams = z.infer<typeof orvletHtmlPreviewRequestParamsSchema>;

export const orvletHtmlPreviewResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), preview: htmlPreviewRenderPayloadSchema }).strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string().max(1_000) }).strict(),
]);
export type OrvletHtmlPreviewResponse = z.infer<typeof orvletHtmlPreviewResponseSchema>;

export const mcpBridgeHtmlPreviewParamsSchema = z
  .object({
    html: z.string().min(1).max(HTML_PAGE_MAX_CHARS),
    width: z
      .number()
      .int()
      .min(VISUAL_REPLY_PREVIEW_MIN_WIDTH)
      .max(VISUAL_REPLY_PREVIEW_MAX_WIDTH)
      .default(VISUAL_REPLY_PREVIEW_DEFAULT_WIDTH),
    appearance: visualReplyAppearanceSchema.default("dark"),
  })
  .strict();
export type McpBridgeHtmlPreviewParams = z.infer<typeof mcpBridgeHtmlPreviewParamsSchema>;

export const mcpBridgeHtmlPreviewResultSchema = htmlPreviewRenderPayloadSchema
  .extend({ missingImages: z.array(z.string()) })
  .strict();
export type McpBridgeHtmlPreviewResult = z.infer<typeof mcpBridgeHtmlPreviewResultSchema>;

export const mcpBridgeHtmlRenderParamsSchema = z
  .object({
    title: z.string().trim().min(1).max(VISUAL_REPLY_MAX_TITLE_LENGTH),
    html: z.string().min(1).max(HTML_PAGE_MAX_CHARS),
    height: z.number().int().min(VISUAL_REPLY_MIN_HEIGHT).max(VISUAL_REPLY_MAX_HEIGHT).optional(),
    placement: visualReplyPlacementSchema.default("inline"),
  })
  .strict();
export type McpBridgeHtmlRenderParams = z.infer<typeof mcpBridgeHtmlRenderParamsSchema>;

export const mcpBridgeHtmlRenderResultSchema = z
  .object({
    status: z.literal("published"),
    title: z.string(),
    html: z.string(),
    bytes: z.number().int().nonnegative(),
    embeddedImages: z.number().int().nonnegative(),
    skippedImages: z.array(visualReplySkippedImageSchema),
    missingImages: z.array(z.string()),
    height: z.number().int().min(VISUAL_REPLY_MIN_HEIGHT).max(VISUAL_REPLY_MAX_HEIGHT).optional(),
    placement: visualReplyPlacementSchema,
  })
  .strict();
export type McpBridgeHtmlRenderResult = z.infer<typeof mcpBridgeHtmlRenderResultSchema>;

export const mcpBridgeVisualReplyParamsSchemas = {
  "visualReply.preview": mcpBridgeHtmlPreviewParamsSchema,
  "visualReply.render": mcpBridgeHtmlRenderParamsSchema,
} as const;

export const mcpBridgeVisualReplyResultSchemas = {
  "visualReply.preview": mcpBridgeHtmlPreviewResultSchema,
  "visualReply.render": mcpBridgeHtmlRenderResultSchema,
} as const;

export const INLINE_VISUAL_REPLY_WIDTH_MODES = ["chat", "wide", "full"] as const;
export type InlineVisualReplyWidthMode = (typeof INLINE_VISUAL_REPLY_WIDTH_MODES)[number];

export function normalizeInlineVisualReplyWidthMode(value: unknown): InlineVisualReplyWidthMode {
  return value === "wide" || value === "full" ? value : "chat";
}
