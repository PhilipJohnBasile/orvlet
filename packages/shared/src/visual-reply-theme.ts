// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Theme CSS variable presets and base stylesheet injection for visual replies
// (specs/visual-replies.md, WS-1C). Pure: no Node, Electron or DOM imports.

export type VisualReplyAppearance = "dark" | "light";

export interface VisualReplyTheme {
  appearance: VisualReplyAppearance;
  variables: Readonly<Record<string, string>>;
}

const DEFAULT_SANS_FONT =
  '-apple-system, BlinkMacSystemFont, "Inter Variable", Inter, "Segoe UI", system-ui, Roboto, "Helvetica Neue", sans-serif';
const DEFAULT_MONO_FONT =
  '"IBM Plex Mono", "SF Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace';

const DEFAULT_LIGHT_VARIABLES: Readonly<Record<string, string>> = {
  "--background": "#f6f6f7",
  "--foreground": "#18181b",
  "--muted": "#ebebed",
  "--muted-foreground": "#52525b",
  "--card": "#ffffff",
  "--card-foreground": "#18181b",
  "--popover": "#ffffff",
  "--popover-foreground": "#18181b",
  "--secondary": "#ebebed",
  "--secondary-foreground": "#18181b",
  "--border": "rgba(24, 24, 27, 0.10)",
  "--input": "#ffffff",
  "--ring": "#3a5fc0",
  "--primary": "#3a5fc0",
  "--primary-foreground": "#ffffff",
  "--accent": "#3a5fc0",
  "--accent-foreground": "#ffffff",
  "--accent-surface": "#e9eefc",
  "--accent-surface-foreground": "#1b4ed8",
  "--destructive": "#c92a2a",
  "--destructive-foreground": "#ffffff",
  "--destructive-surface": "#fdecec",
  "--warning": "#9c4e00",
  "--warning-foreground": "#ffffff",
  "--warning-surface": "#fff4eb",
  "--success": "#1e8a3e",
  "--success-foreground": "#ffffff",
  "--info": "#0b7fff",
  "--info-foreground": "#1b4ed8",
  "--code-background": "#ececef",
  "--code-foreground": "#18181b",
  "--chart-1": "#0b7fff",
  "--chart-2": "#1e8a3e",
  "--chart-3": "#9e77ed",
  "--chart-4": "#e03131",
  "--chart-5": "#e07b00",
  "--chart-6": "#0aa7a7",
  "--radius": "0.5rem",
  "--font-sans": DEFAULT_SANS_FONT,
  "--font-mono": DEFAULT_MONO_FONT,
};

const DEFAULT_DARK_VARIABLES: Readonly<Record<string, string>> = {
  "--background": "#0a0a0b",
  "--foreground": "#f4f4f5",
  "--muted": "#1d1d22",
  "--muted-foreground": "#a1a1aa",
  "--card": "#151518",
  "--card-foreground": "#f4f4f5",
  "--popover": "#151518",
  "--popover-foreground": "#f4f4f5",
  "--secondary": "#1d1d22",
  "--secondary-foreground": "#f4f4f5",
  "--border": "rgba(255, 255, 255, 0.09)",
  "--input": "#151518",
  "--ring": "#6e93ff",
  "--primary": "#7aa8ff",
  "--primary-foreground": "#0a0a0b",
  "--accent": "#7aa8ff",
  "--accent-foreground": "#0a0a0b",
  "--accent-surface": "#1c2233",
  "--accent-surface-foreground": "#7aa8ff",
  "--destructive": "#ff5265",
  "--destructive-foreground": "#ffffff",
  "--destructive-surface": "#2f1519",
  "--warning": "#f5a524",
  "--warning-foreground": "#0a0a0b",
  "--warning-surface": "#2d2110",
  "--success": "#4ade80",
  "--success-foreground": "#0a0a0b",
  "--info": "#38bdf8",
  "--info-foreground": "#7dd3fc",
  "--code-background": "#111114",
  "--code-foreground": "#f4f4f5",
  "--chart-1": "#7aa8ff",
  "--chart-2": "#4ade80",
  "--chart-3": "#c084fc",
  "--chart-4": "#ff5265",
  "--chart-5": "#f5a524",
  "--chart-6": "#38bdf8",
  "--radius": "0.5rem",
  "--font-sans": DEFAULT_SANS_FONT,
  "--font-mono": DEFAULT_MONO_FONT,
};

export function defaultVisualReplyTheme(appearance: VisualReplyAppearance): VisualReplyTheme {
  return {
    appearance,
    variables: appearance === "light" ? { ...DEFAULT_LIGHT_VARIABLES } : { ...DEFAULT_DARK_VARIABLES },
  };
}

export function sanitizeVisualReplyThemeCss(theme: VisualReplyTheme): string {
  const declarations = Object.entries(theme.variables)
    .filter(([name]) => /^--[a-z0-9-]+$/u.test(name))
    .map(([name, value]) => `${name}:${String(value).replace(/[;{}<>]/gu, "")};`)
    .join("");
  return `:root{color-scheme:${theme.appearance === "light" ? "light" : "dark"};${declarations}}`;
}

export const VISUAL_REPLY_BASE_CSS =
  "html{box-sizing:border-box;padding:8px;background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;scrollbar-width:none}" +
  "html::-webkit-scrollbar{display:none}*,*::before,*::after{box-sizing:inherit}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}" +
  ":where(:focus-visible){outline:2px solid var(--ring);outline-width:2px!important;outline-offset:-2px!important}" +
  ":where(img:not(a[href] img,button img)){cursor:zoom-in}";

export const VISUAL_REPLY_THEME_STYLE_ID = "orvlet-visual-reply-theme";

const INERT_HTML_MARKUP_PATTERN =
  /<!--[\s\S]*?(?:-->|$)|<(script|style|template|textarea|title|xmp)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu;

/**
 * Replaces HTML comments and raw-text/template element contents with equal-length spaces so
 * structural tag lookups (`<head>`, `<html>`, `<meta>`, `<img>`) preserve string indices without
 * matching literal tag text inside scripts, styles, comments, or templates.
 */
export function blankInertHtmlMarkup(html: string): string {
  return html.replace(INERT_HTML_MARKUP_PATTERN, (match) => " ".repeat(match.length));
}

/** Injects Orvlet's base theme stylesheet and default meta tags before page styles. */
export function injectVisualReplyThemeHead(html: string, theme: VisualReplyTheme): string {
  if (html.includes(`id="${VISUAL_REPLY_THEME_STYLE_ID}"`)) return html;
  const searchable = blankInertHtmlMarkup(html);
  const css = `${sanitizeVisualReplyThemeCss(theme)}${VISUAL_REPLY_BASE_CSS}`;
  const markup = [
    /<meta\s[^>]*charset/iu.test(searchable.slice(0, 4096)) ? "" : '<meta charset="utf-8">',
    /<meta\s[^>]*name\s*=\s*["']?viewport/iu.test(searchable)
      ? ""
      : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style id="${VISUAL_REPLY_THEME_STYLE_ID}">${css}</style>`,
  ].join("");
  const headOpen = /<head(?:\s(?:[^"'>]|"[^"]*"|'[^']*')*)?>/iu.exec(searchable);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return html.slice(0, at) + markup + html.slice(at);
  }
  const htmlOpen = /<html(?:\s(?:[^"'>]|"[^"]*"|'[^']*')*)?>/iu.exec(searchable);
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/iu.exec(searchable);
  if (doctype) {
    const at = doctype[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  return `<!doctype html><head>${markup}</head>${html}`;
}

export const VISUAL_REPLY_LAYOUT_GUIDE =
  "Frame width is reply width (728px desktop, ~360px phone) on the thread background. Leave html, body, and the outer element transparent/unboxed without double card chrome. Use theme CSS variables on :root (--background, --foreground, --muted, --card, --popover, --secondary, --border, --ring, --primary, --accent, --destructive, --warning, --success, --info, --code-background, --chart-1..6, --radius, --font-sans, --font-mono). Let content set height; never use vh units or height:100% on html/body.";

export const PUBLISH_HTML_PAGE_TOOL_NAME = "publish_html_page";
export const HTML_RENDER_TOOL_NAME = "html_render";
export const HTML_PREVIEW_TOOL_NAME = "html_preview";

const VISUAL_REPLY_PUBLISH_NAME_PATTERN =
  /(?:^|__|[.:/])(publish_html_page|html_render)$|^mcp_[a-z0-9-]+_(publish_html_page|html_render)$/iu;
const VISUAL_REPLY_PREVIEW_NAME_PATTERN =
  /(?:^|__|[.:/])html_preview$|^mcp_[a-z0-9-]+_html_preview$/iu;

export function isVisualReplyPublishToolName(name: string | null | undefined): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  return (
    trimmed === PUBLISH_HTML_PAGE_TOOL_NAME ||
    trimmed === HTML_RENDER_TOOL_NAME ||
    VISUAL_REPLY_PUBLISH_NAME_PATTERN.test(trimmed)
  );
}

export function isVisualReplyPreviewToolName(name: string | null | undefined): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  return trimmed === HTML_PREVIEW_TOOL_NAME || VISUAL_REPLY_PREVIEW_NAME_PATTERN.test(trimmed);
}

/** Code-point-safe label truncation so multi-byte emoji are never split into lone surrogates. */
export function truncateVisualReplyLabel(value: string, maxCodePoints = 64): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const points = Array.from(trimmed);
  if (points.length <= maxCodePoints) return trimmed;
  return `${points.slice(0, Math.max(1, maxCodePoints - 1)).join("")}…`;
}

/** Produces a filesystem-safe `.html` filename from a visual reply title. */
export function visualReplyFileName(title: string): string {
  const cleaned = truncateVisualReplyLabel(
    title
      .replace(/\.html?$/iu, "")
      .replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, " ")
      .replace(/\s+/gu, "-")
      .replace(/^-+|-+$/gu, ""),
    72,
  ).replace(/…$/u, "");
  return `${cleaned || "visual-reply"}.html`;
}

export interface VisualReplyInlineImage {
  src: string;
  name: string;
}

const MAX_EXTRACTED_INLINE_IMAGES = 64;
const SAFE_VISUAL_REPLY_IMAGE_SRC_PATTERN =
  /^(?:data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[a-z0-9+/=\s]+|https?:\/\/\S+)$/iu;

export function isSafeVisualReplyImageSrc(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && SAFE_VISUAL_REPLY_IMAGE_SRC_PATTERN.test(value.trim());
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function readTagAttribute(tagText: string, attributeName: string): string {
  const pattern = new RegExp(
    `(?:^|\\s)${attributeName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`,
    "iu",
  );
  const match = pattern.exec(tagText);
  return decodeBasicHtmlEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? "");
}

/**
 * Extracts clickable image sources from non-inert HTML markup in document order. Used as a host-side
 * fallback when embedded data URIs exceed the sandbox bridge message byte limit.
 */
export function extractHtmlInlineImages(html: string): VisualReplyInlineImage[] {
  const searchable = blankInertHtmlMarkup(html);
  const images: VisualReplyInlineImage[] = [];
  const imgTagPattern = /<img\b[^>]*>/giu;
  let match: RegExpExecArray | null;
  while ((match = imgTagPattern.exec(searchable)) !== null) {
    if (images.length >= MAX_EXTRACTED_INLINE_IMAGES) break;
    const rawTag = html.slice(match.index, match.index + match[0].length);
    const src = readTagAttribute(rawTag, "src").trim();
    if (!isSafeVisualReplyImageSrc(src)) continue;
    const alt = truncateVisualReplyLabel(readTagAttribute(rawTag, "alt"));
    images.push({
      src,
      name: alt || `Image ${images.length + 1}`,
    });
  }
  return images;
}
