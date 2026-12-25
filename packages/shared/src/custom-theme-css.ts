// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Sandboxed local-only custom theme CSS validation, published theme schema, and restyle guide
 * (specs/themes.md, WS-2E). Pure: no DOM or filesystem access.
 */
import { z } from "zod";
import {
  COLOR_THEME_IDS,
  THEME_TOKEN_NAMES,
  checkThemeContrast,
  isThemeColorValue,
  type ContrastWarning,
  type ThemeTokens,
} from "./color-themes.js";

export const CUSTOM_THEME_CSS_MAX_BYTES = 100_000;
export const CUSTOM_THEME_BACKGROUND_MAX_BYTES = 16 * 1024 * 1024;
export const CUSTOM_THEME_BACKGROUND_EXTENSIONS = ["webp", "png", "jpg", "jpeg"] as const;
export type CustomThemeBackgroundExtension = (typeof CUSTOM_THEME_BACKGROUND_EXTENSIONS)[number];

export const PUBLISHED_THEME_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

const RESERVED_THEME_IDS: ReadonlySet<string> = new Set([
  ...(COLOR_THEME_IDS as readonly string[]),
  "custom",
  "default",
  "system",
]);

const TOKEN_SET: ReadonlySet<string> = new Set(THEME_TOKEN_NAMES);
const SAFE_DATA_IMAGE_URI = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/iu;
const SAFE_SVG_FRAGMENT_URI = /^#[A-Za-z0-9_-]+$/u;
const REMOTE_OR_UNSAFE_SCHEME = /^(?:https?:|file:|javascript:|vbscript:|blob:|ftp:|ws:|wss:|\/\/)/iu;
const MAX_TOKENS_PER_APPEARANCE = 120;

export function isPublishableThemeId(id: string): boolean {
  const trimmed = id.trim();
  return PUBLISHED_THEME_ID_PATTERN.test(trimmed) && !RESERVED_THEME_IDS.has(trimmed);
}

export type CustomThemeCssValidationResult =
  | { ok: true; css: string; byteLength: number }
  | { ok: false; error: string };

/** Decode CSS escape sequences (`\XX` hex or `\c`) so obfuscated rules cannot bypass static checks. */
function decodeCssEscapes(text: string): string {
  return text.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\r\n\f]?|([^\r\n\f]))/gu, (_m, hex: string | undefined, char: string | undefined) => {
    if (char !== undefined) return char;
    const codePoint = Number.parseInt(hex ?? "", 16);
    if (!Number.isFinite(codePoint) || codePoint === 0 || codePoint > 0x10ffff) return "\uFFFD";
    return String.fromCodePoint(codePoint);
  });
}

/** Strip CSS block comments while preserving string literals; returns null on unterminated comment. */
function stripCssComments(css: string): string | null {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < css.length) {
    const ch = css[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < css.length) {
        out += css[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end === -1) return null;
      out += " ";
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Extract all arguments of `url(...)` calls (case-insensitive) from comment-stripped, decoded CSS. */
function extractUrlTargets(css: string): { ok: true; urls: string[] } | { ok: false; error: string } {
  const urls: string[] = [];
  const lower = css.toLowerCase();
  let index = 0;
  while (index < css.length) {
    const matchPos = lower.indexOf("url(", index);
    if (matchPos === -1) break;
    const prev = matchPos > 0 ? css[matchPos - 1]! : "";
    if (/[A-Za-z0-9_-]/u.test(prev)) {
      index = matchPos + 4;
      continue;
    }
    let cursor = matchPos + 4;
    while (cursor < css.length && /\s/u.test(css[cursor]!)) cursor += 1;
    let raw = "";
    const first = css[cursor];
    if (first === "'" || first === '"') {
      const quote = first;
      cursor += 1;
      let closed = false;
      while (cursor < css.length) {
        const c = css[cursor]!;
        if (c === "\\" && cursor + 1 < css.length) {
          raw += css[cursor + 1]!;
          cursor += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          cursor += 1;
          break;
        }
        raw += c;
        cursor += 1;
      }
      if (!closed) return { ok: false, error: "Custom CSS contains an unterminated quoted url()." };
      while (cursor < css.length && /\s/u.test(css[cursor]!)) cursor += 1;
      if (css[cursor] !== ")") return { ok: false, error: "Custom CSS contains a malformed url() call." };
      cursor += 1;
    } else {
      let closed = false;
      while (cursor < css.length) {
        const c = css[cursor]!;
        if (c === ")") {
          closed = true;
          cursor += 1;
          break;
        }
        if (c === "(" || c === "'" || c === '"') {
          return { ok: false, error: "Custom CSS contains an invalid unquoted url()." };
        }
        raw += c;
        cursor += 1;
      }
      if (!closed) return { ok: false, error: "Custom CSS contains an unterminated url() call." };
    }
    urls.push(raw.trim());
    index = cursor;
  }
  return { ok: true, urls };
}

function validateUrlTarget(target: string): string | null {
  if (!target) return "Custom CSS url() cannot be empty.";
  const decoded = decodeCssEscapes(target).trim();
  if (/^data:image\/svg\+xml/iu.test(decoded)) {
    return "Custom CSS cannot embed SVG data: URIs; use PNG, JPEG, WebP, or GIF.";
  }
  if (SAFE_SVG_FRAGMENT_URI.test(decoded) || SAFE_DATA_IMAGE_URI.test(decoded)) {
    return null;
  }
  if (REMOTE_OR_UNSAFE_SCHEME.test(decoded)) {
    return `Custom CSS blocks remote or unsafe URLs (${decoded.slice(0, 32)}).`;
  }
  return "Custom CSS url() only allows local #fragment references or base64 PNG/JPEG/WebP/GIF data URIs.";
}

/**
 * Statically validates local-only custom theme CSS (<= 100 KB). Rejects `@import`, remote or unsafe
 * `url(...)`, `image-set(...)`, `src(...)`, `expression(...)`, `behavior:`, `-moz-binding`, and
 * `</style` breakouts (including CSS escape obfuscation).
 */
export function validateCustomThemeCss(css: string): CustomThemeCssValidationResult {
  if (typeof css !== "string") return { ok: false, error: "Custom CSS must be text." };
  if (css.includes("\0")) return { ok: false, error: "Custom CSS cannot contain null bytes." };
  const byteLength = new TextEncoder().encode(css).byteLength;
  if (byteLength > CUSTOM_THEME_CSS_MAX_BYTES) {
    return { ok: false, error: `Custom CSS exceeds the ${CUSTOM_THEME_CSS_MAX_BYTES / 1000} KB limit.` };
  }
  const stripped = stripCssComments(css);
  if (stripped === null) {
    return { ok: false, error: "Custom CSS contains an unterminated comment." };
  }
  const decoded = decodeCssEscapes(stripped);
  for (const sample of [stripped, decoded]) {
    if (/<\s*\/\s*style\b/iu.test(sample)) {
      return { ok: false, error: "Custom CSS cannot contain a closing </style> tag." };
    }
    if (/@import\b/iu.test(sample)) {
      return { ok: false, error: "Custom CSS cannot use @import rules." };
    }
    if (/\bexpression\s*\(/iu.test(sample)) {
      return { ok: false, error: "Custom CSS cannot use expression()." };
    }
    if (/(?:^|[;{\s])behavior\s*:/iu.test(sample) || /-moz-binding\s*:/iu.test(sample)) {
      return { ok: false, error: "Custom CSS cannot use behavior or -moz-binding properties." };
    }
    if (/(?:-webkit-)?image-set\s*\(/iu.test(sample) || /(?:^|[^A-Za-z0-9_-])src\s*\(/iu.test(sample)) {
      return { ok: false, error: "Custom CSS cannot use image-set() or src(); use var(--theme-background-image) or inline raster data URIs." };
    }
    const extracted = extractUrlTargets(sample);
    if (!extracted.ok) return extracted;
    for (const target of extracted.urls) {
      const issue = validateUrlTarget(target);
      if (issue) return { ok: false, error: issue };
    }
  }
  return { ok: true, css, byteLength };
}

export function sanitizeCustomThemeCss(css: string): string | null {
  const result = validateCustomThemeCss(css);
  return result.ok ? result.css : null;
}

const publishedTokenMapSchema = z
  .record(z.string(), z.string())
  .superRefine((map, context) => {
    const entries = Object.entries(map);
    if (entries.length > MAX_TOKENS_PER_APPEARANCE) {
      context.addIssue({ code: "custom", message: `at most ${MAX_TOKENS_PER_APPEARANCE} tokens` });
    }
    for (const [key, value] of entries) {
      if (!TOKEN_SET.has(key)) {
        context.addIssue({ code: "custom", path: [key], message: "not a DESIGN.md color token" });
      } else if (!isThemeColorValue(value)) {
        context.addIssue({ code: "custom", path: [key], message: "not a valid CSS color value" });
      }
    }
  });

export const publishedThemeFileSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(60),
    light: publishedTokenMapSchema.optional(),
    dim: publishedTokenMapSchema.optional(),
    dark: publishedTokenMapSchema.optional(),
    css: z
      .string()
      .optional()
      .superRefine((value, context) => {
        if (value === undefined) return;
        const result = validateCustomThemeCss(value);
        if (!result.ok) context.addIssue({ code: "custom", message: result.error });
      }),
    backgroundImagePath: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .refine((value) => !value.includes("\0") && !value.includes(".."), {
        message: "backgroundImagePath must be a safe local path without traversal",
      })
      .optional(),
    backgroundOpacity: z.number().min(0).max(1).optional(),
    updatedAt: z.string().max(64).optional(),
  })
  .refine(
    (theme) =>
      theme.light !== undefined ||
      theme.dim !== undefined ||
      theme.dark !== undefined ||
      (theme.css !== undefined && theme.css.trim().length > 0) ||
      theme.backgroundImagePath !== undefined,
    { message: "A published theme needs color tokens, custom CSS, or a local background image." },
  );

export type PublishedThemeFile = z.infer<typeof publishedThemeFileSchema>;

export function checkPublishedThemeContrast(theme: Pick<PublishedThemeFile, "light" | "dim" | "dark">): ContrastWarning[] {
  const warnings: ContrastWarning[] = [];
  if (theme.light) warnings.push(...checkThemeContrast(theme.light as ThemeTokens, "light"));
  if (theme.dim) warnings.push(...checkThemeContrast(theme.dim as ThemeTokens, "dim"));
  if (theme.dark) warnings.push(...checkThemeContrast(theme.dark as ThemeTokens, "dark"));
  return warnings;
}

export const ORVLET_THEME_CSS_SELECTORS = [
  ":root",
  ".dark",
  ".dim",
  '[data-orvlet-surface="sidebar"]',
  '[data-orvlet-surface="header"]',
  '[data-orvlet-surface="composer"]',
  '[data-orvlet-surface="transcript"]',
  '[data-orvlet-surface="panel"]',
] as const;

export const ORVLET_THEME_RESTYLE_GUIDE = {
  colorRoles: [
    "background",
    "background-alt",
    "card",
    "popover",
    "sidebar",
    "panel",
    "header",
    "foreground",
    "foreground-subtle",
    "foreground-subtlest",
    "border",
    "border-hover",
    "primary",
    "primary-foreground",
    "brand",
    "ring",
    "success",
    "warning",
    "destructive",
    "terminal-bg",
    "terminal-fg",
  ] as const,
  cssSelectors: ORVLET_THEME_CSS_SELECTORS,
  backgroundVariable: "--theme-background-image",
  cssMaxBytes: CUSTOM_THEME_CSS_MAX_BYTES,
  rules: [
    "All theme color values must be hex, rgb(), rgba(), hsl(), or hsla() tokens from DESIGN.md.",
    "Custom CSS is local-only and capped at 100 KB. @import, remote URLs (http/https/protocol-relative), expression(), image-set(), src(), and SVG data URIs are blocked.",
    "Reference verified local background images through var(--theme-background-image) or base64 PNG/JPEG/WebP/GIF data URIs.",
    "Preserve WCAG AA contrast (>= 4.5:1 for primary text, >= 3:1 for secondary accents). Low-contrast palettes emit warnings in confirmation and Settings.",
  ] as const,
};
