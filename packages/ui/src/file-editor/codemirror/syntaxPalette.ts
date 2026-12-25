export const mix = (color: string, percent: number, other: string) => `color-mix(in oklab, ${color} ${percent}%, ${other})`;

/**
 * A palette slot: prefers the active Code theme's `--code-syntax-*` token (Mix-and-Match),
 * falling back to `--color-syntax-*` and then a semantic color mix (specs/themes.md).
 */
const syntaxSlot = (slot: string, mixed: string) =>
  `var(--code-syntax-${slot}, var(--color-syntax-${slot}, ${mixed}))`;

/** Syntax families as custom properties on the editor root; every value derives from theme tokens. */
export const EDITOR_SYNTAX_PALETTE: Record<string, string> = {
  "--ed-keyword": syntaxSlot(
    "keyword",
    mix(mix("var(--color-destructive)", 65, "var(--color-icon-blue)"), 78, "var(--color-foreground)"),
  ),
  "--ed-string": syntaxSlot("string", mix("var(--color-warning)", 55, "var(--color-destructive)")),
  "--ed-string-special": syntaxSlot("string-special", mix("var(--color-warning)", 70, "var(--color-foreground)")),
  "--ed-value": syntaxSlot("value", mix("var(--color-icon-blue)", 85, "var(--color-foreground)")),
  "--ed-constant": syntaxSlot("constant", mix("var(--color-icon-blue)", 55, "var(--color-destructive)")),
  "--ed-type": syntaxSlot(
    "type",
    mix(mix("var(--color-success)", 55, "var(--color-icon-blue)"), 78, "var(--color-foreground)"),
  ),
  "--ed-function": syntaxSlot("function", mix("var(--color-icon-blue)", 68, "var(--color-foreground)")),
  "--ed-property": syntaxSlot("property", mix("var(--color-success)", 68, "var(--color-foreground)")),
  "--ed-parameter": syntaxSlot("parameter", mix("var(--color-warning)", 55, "var(--color-foreground)")),
  "--ed-tag": syntaxSlot("tag", mix("var(--color-destructive)", 70, "var(--color-foreground)")),
  "--ed-comment": syntaxSlot("comment", "var(--code-fg-subtle, var(--color-foreground-subtle))"),
  "--ed-punctuation": syntaxSlot("punctuation", mix("var(--code-fg, var(--color-foreground))", 70, "transparent")),
  "--ed-meta": syntaxSlot("meta", "var(--code-fg-subtle, var(--color-foreground-subtle))"),
  "--ed-current-line": `var(--code-current-line, ${mix("var(--code-fg, var(--color-foreground))", 7, "transparent")})`,
  "--ed-selection": `var(--code-selection, ${mix("var(--code-brand, var(--color-brand))", 22, "transparent")})`,
  "--ed-selection-focused": `var(--code-selection-focused, ${mix("var(--code-brand, var(--color-brand))", 32, "transparent")})`,
  "--ed-git-added": "var(--code-diff-added, var(--color-success))",
  "--ed-git-modified": mix("var(--code-icon-blue, var(--color-icon-blue))", 80, "var(--code-fg, var(--color-foreground))"),
  "--ed-git-deleted": "var(--code-diff-removed, var(--color-destructive))",
};
