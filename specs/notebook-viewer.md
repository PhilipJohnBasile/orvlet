# Jupyter notebook viewer model (row 2076)

`packages/shared/src/notebook-model.ts` turns an `.ipynb` document into cells with stable ids
(`id`, or `cell-<index>` before nbformat 4.5; duplicates get an index suffix), never executes code.

- **Outputs.** One representation per output, richest safe first: PNG/JPEG/GIF (strict base64),
  SVG source, sanitized HTML, JSON, plain text. Stream and error outputs are text. ANSI escapes are removed.
- **HTML sanitizer.** Allow-listed tags and attributes only; script, style, iframe, object, embed,
  svg, form and comments are dropped with their content; `href`/`src` keep only http(s), mailto,
  fragment, root-relative or base64 image data URLs.
- **Diff.** `diffNotebooks` compares by cell id: `added`, `removed`, `source` (source or kind
  changed), `outputs` (only outputs changed), `unchanged`.

## Viewer and comments (`/feedback <file.ipynb>`)

`.ipynb` is an element-feedback file kind (`notebook`). The snapshot carries the cells (`notebook.cells`);
`NotebookElements` (`packages/ui/src/review/NotebookView.tsx`) renders markdown cells, code cells with their
execution count and outputs (text, JSON, image, SVG through an inert `<img>`, sanitized HTML). **Comment** on a
cell creates a `notebookCell` target by cell id (`buildNotebookCellTarget`); it resolves *current* while the
cell's source is unchanged (also after the cell moves), *stale* when its source changed, *deleted* when the cell
is gone. The pane keeps the notebook as first loaded; after **Reload** each cell is marked Added, Source
changed or Outputs changed and removed cells are listed (`diffNotebooks`). Notebook cells are not edited by
element (no edit target).

## Executed
- `pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/notebook-model.row2076.test.ts` (parser, outputs, sanitizer, diff, snapshot, anchors)
- `cd packages/ui && pnpm exec tsx --test test/notebookView.row2076.test.tsx` (1 pass)
- Real Electron: `tests/fixtures/feedback-viewers.row2075.mjs` (receipt `row2076/electron`).

## Not run
- The diff is against the notebook as first loaded in the pane, not against Git.
