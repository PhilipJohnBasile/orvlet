# PDF page-region comments (row 2078)

`packages/shared/src/pdf-region.ts` holds the geometry for a comment on a rectangle of a PDF page.

- A drag between two points on a page becomes fractions (0-1) of that page's width and height; drags
  under 4 px are ignored; the rectangle is clamped to the page.
- A stored region is placed from page heights alone (`pdfRegionRect`), so it stays placeable while
  its page is outside the render window (`pdfRenderWindow` keeps visible pages plus overscan).

## Viewer and comments (`/feedback <file.pdf>`)

`.pdf` is an element-feedback file kind (`pdf`; the snapshot carries the bytes up to 8 MiB). `PdfElements`
shows the PDF viewer with a drag overlay (`PdfRegionOverlay` in `pdf-viewer.tsx`, above the text layer): a drawn
rectangle becomes a `pdfRegion` target (`pdfSha256`, `page`, fractions x, y, w, h; `buildPdfRegionTarget`). The
viewer renders one page at a time, so a comment on another page cannot be on screen: every region comment is
listed as **Page N · region M** and choosing it shows that page with its region outlined (`requestedPage`). A region
resolves *current* for the same PDF bytes and *stale* when the PDF changed (page and region can no longer be
verified); it has no edit target.

## Executed
- `pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/pdf-region.row2078.test.ts packages/shared/test/pdf-region-target.row2078.test.ts`
- Real Electron: `tests/fixtures/feedback-viewers.row2075.mjs`: regions drawn with the mouse on pages 1 and 2, list and jump, relaunch resolves both (receipt `row2078/electron`).

## Not run
- Multi-page continuous scrolling does not exist in this viewer.
