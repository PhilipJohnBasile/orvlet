# Markdown preview heading outline (row 2079)

A Markdown preview with two or more headings shows a collapsible "Outline" bar. Items are indented
by heading level; clicking one scrolls the Nth rendered heading element (`h1`-`h6`) of the preview
into view.

- `extractMarkdownHeadings` (`packages/shared/src/markdown-outline.ts`) finds ATX and Setext headings,
  skipping front matter and fenced code (``` and ~~~); markup in the heading text is removed.
- `MarkdownOutline` (`packages/ui/src/MarkdownOutline.tsx`) is mounted by `MarkdownPreviewContent`.
- Heading elements written as raw HTML in the Markdown shift the Nth-heading mapping; they are not counted.

## Executed
- `pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/markdown-outline.row2079.test.ts` (3 pass)
- `cd packages/ui && pnpm exec tsx --test test/markdownOutline.row2079.test.tsx` (1 pass)
- Real Electron: `tests/fixtures/preview-polish-real-app.row2079.mjs`: guide.md opened from the Files tree, Outline listed 25+ headings, choosing "Detail 11" scrolled the preview until the heading was in the window.
