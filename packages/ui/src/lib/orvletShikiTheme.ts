// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Worker-safe Shiki / TextMate theme registration powered by Orvlet's `--code-*` CSS variables
 * (specs/themes.md, "App + Code theme Mix-and-Match"). Because token colors reference CSS custom
 * properties, switching App or Code themes repaints fenced code blocks, code viewers, and diffs
 * immediately without re-tokenizing.
 */
import type { BundledTheme, ThemeRegistration } from "@orvlet/shared/native-syntax";

export const ORVLET_CODE_SHIKI_THEME = "orvlet-code" as const;
export const ORVLET_DIFFS_LIGHT_THEME = "orvlet-code-light" as const;
export const ORVLET_DIFFS_DARK_THEME = "orvlet-code-dark" as const;

export type OrvletShikiThemeName =
  | typeof ORVLET_CODE_SHIKI_THEME
  | typeof ORVLET_DIFFS_LIGHT_THEME
  | typeof ORVLET_DIFFS_DARK_THEME;

export type CodeHighlightTheme = BundledTheme | OrvletShikiThemeName;

export function isOrvletShikiTheme(theme: string): theme is OrvletShikiThemeName {
  return (
    theme === ORVLET_CODE_SHIKI_THEME ||
    theme === ORVLET_DIFFS_LIGHT_THEME ||
    theme === ORVLET_DIFFS_DARK_THEME
  );
}

const slot = (name: string) => `var(--code-syntax-${name}, var(--color-syntax-${name}, var(--code-fg, var(--color-foreground))))`;

/** Builds a CSS-variable-backed Shiki theme registration matching Orvlet's 13 calibrated syntax tokens. */
export function createOrvletShikiTheme(
  name: OrvletShikiThemeName = ORVLET_CODE_SHIKI_THEME,
  type: "light" | "dark" = name === ORVLET_DIFFS_LIGHT_THEME ? "light" : "dark",
): ThemeRegistration {
  return {
    name,
    type,
    colors: {
      "editor.background": "var(--code-bg, var(--color-background))",
      "editor.foreground": "var(--code-fg, var(--color-foreground))",
    },
    tokenColors: [
      {
        scope: [
          "comment",
          "punctuation.definition.comment",
          "string.comment",
        ],
        settings: { foreground: slot("comment"), fontStyle: "italic" },
      },
      {
        scope: [
          "keyword",
          "keyword.control",
          "keyword.other",
          "storage",
          "storage.type",
          "storage.modifier",
          "variable.language.this",
          "variable.language.self",
          "variable.language.super",
        ],
        settings: { foreground: slot("keyword") },
      },
      {
        scope: [
          "keyword.operator",
          "punctuation",
          "punctuation.separator",
          "punctuation.terminator",
          "punctuation.accessor",
          "meta.brace",
        ],
        settings: { foreground: slot("punctuation") },
      },
      {
        scope: [
          "string",
          "string.quoted",
          "string.template",
          "punctuation.definition.string",
        ],
        settings: { foreground: slot("string") },
      },
      {
        scope: [
          "string.regexp",
          "constant.character.escape",
          "string.interpolated",
          "punctuation.section.embedded",
        ],
        settings: { foreground: slot("string-special") },
      },
      {
        scope: [
          "constant.numeric",
          "constant.language.boolean",
          "constant.language.null",
          "constant.language.undefined",
          "keyword.other.unit",
        ],
        settings: { foreground: slot("value") },
      },
      {
        scope: [
          "constant.language",
          "constant.other",
          "variable.other.constant",
          "variable.other.enummember",
          "support.constant",
        ],
        settings: { foreground: slot("constant") },
      },
      {
        scope: [
          "entity.name.type",
          "entity.name.class",
          "entity.name.namespace",
          "entity.other.inherited-class",
          "support.type",
          "support.class",
        ],
        settings: { foreground: slot("type") },
      },
      {
        scope: [
          "entity.name.function",
          "meta.function-call",
          "support.function",
          "entity.name.method",
        ],
        settings: { foreground: slot("function") },
      },
      {
        scope: [
          "variable.other.property",
          "variable.other.object.property",
          "support.type.property-name",
          "entity.other.attribute-name",
          "meta.object-literal.key",
        ],
        settings: { foreground: slot("property") },
      },
      {
        scope: [
          "variable.parameter",
          "meta.parameter",
        ],
        settings: { foreground: slot("parameter") },
      },
      {
        scope: [
          "entity.name.tag",
          "support.class.component",
        ],
        settings: { foreground: slot("tag") },
      },
      {
        scope: [
          "meta.decorator",
          "meta.annotation",
          "punctuation.decorator",
          "meta.preprocessor",
          "keyword.control.directive",
        ],
        settings: { foreground: slot("meta") },
      },
      {
        scope: ["markup.heading", "markup.bold"],
        settings: { foreground: slot("function"), fontStyle: "bold" },
      },
      {
        scope: ["markup.italic"],
        settings: { fontStyle: "italic" },
      },
      {
        scope: ["markup.inserted", "markup.inserted.diff"],
        settings: { foreground: "var(--code-diff-added, var(--color-diff-added, var(--color-success)))" },
      },
      {
        scope: ["markup.deleted", "markup.deleted.diff", "invalid", "invalid.illegal"],
        settings: { foreground: "var(--code-diff-removed, var(--color-diff-removed, var(--color-destructive)))" },
      },
    ],
  };
}
