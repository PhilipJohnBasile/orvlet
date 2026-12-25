// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// YAML frontmatter handling for the rendered Markdown file view (specs/artifacts.md, row 2248).

const FRONTMATTER_OPEN = /^---[ \t]*$/u;
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*$/u;

/**
 * The document with a leading YAML frontmatter block removed, for rendered display only.
 *
 * Frontmatter is an opening `---` line at the very start of the file (a UTF-8 BOM may precede
 * it), closed by a `---` or `...` line. Without a closing line the text is returned unchanged:
 * a document that merely starts with a horizontal rule keeps rendering as written. The source
 * text itself is never modified; selection-to-source mapping keeps using it.
 */
export function stripMarkdownFrontmatter(content: string): string {
  const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = text.split(/\r?\n/u);
  if (!FRONTMATTER_OPEN.test(lines[0] ?? "")) return content;
  for (let index = 1; index < lines.length; index += 1) {
    if (FRONTMATTER_CLOSE.test(lines[index]!)) {
      return lines.slice(index + 1).join("\n");
    }
  }
  return content;
}
