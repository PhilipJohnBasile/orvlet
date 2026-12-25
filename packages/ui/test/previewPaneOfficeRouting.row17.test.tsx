// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/previewPaneOfficeRouting.row17.test.tsx
// Row 17 (Office and PDF preview): pdf/docx/xlsx/pptx files reach their own renderer through the real
// routing in PreviewPaneContent, with kinds from the real path classifiers PreviewPane uses.
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PreviewPaneContent } from "../src/previewPaneContent.js";
import { isPdfPreviewPath, isPptxPreviewPath, type CodeViewerSource } from "../src/lib/codeViewer.js";
import { getOfficeFilePreviewKind } from "../src/lib/officeFilePreview.js";

const noop = () => {};
// Only the routing inputs vary per case; the rest are inert props the routed branches never read.
function render(source: CodeViewerSource, overrides: Record<string, unknown> = {}): string {
  const props = {
    source,
    filePreview: null,
    fileTooLarge: false,
    loadingInitial: false,
    loadingImagePreview: false,
    imagePreview: null,
    mediaSource: null,
    loadingMediaPreview: false,
    mediaPreviewUrl: null,
    onMediaError: noop,
    onMediaLoadedMetadata: noop,
    loadingPdfPreview: false,
    pdfViewerSource: null,
    pdfViewerLabels: { loading: "PDF-ROUTED", loadError: "e", noData: "e", previousPage: "e", nextPage: "e", pageInput: "e", zoomIn: "e", zoomOut: "e" },
    loadingOfficePreview: false,
    officePreview: null,
    officePreviewKind: null,
    loadingPptxPreview: false,
    pptxPreviewData: null,
    pptxViewerLabels: { loading: "PPTX-ROUTED" },
    pptxReferenceSource: null,
    pptxReferenceNavigation: null,
    pptxReferenceNavigationReady: false,
    error: null,
    resolvedTheme: "light",
    markdownViewMode: "preview",
    svgViewMode: "preview",
    wrapLongLines: false,
    codeComments: [],
    ...overrides,
  };
  return renderToStaticMarkup(
    <OrvletIntlProvider>
      <PreviewPaneContent {...(props as never)} />
    </OrvletIntlProvider>,
  );
}

test("path classifiers route each document extension to its preview kind", () => {
  assert.equal(isPdfPreviewPath("/w/report.PDF"), true);
  assert.equal(isPptxPreviewPath("/w/deck.pptx"), true);
  assert.equal(getOfficeFilePreviewKind("/w/letter.docx"), "docx");
  assert.equal(getOfficeFilePreviewKind("/w/book.xlsx"), "excel");
  assert.equal(getOfficeFilePreviewKind("/w/notes.txt"), null);
  assert.equal(isPdfPreviewPath("/w/deck.pptx"), false);
  assert.equal(isPptxPreviewPath("/w/report.pdf"), false);
});

test("a pdf source renders the PDF viewer branch and a pptx source the PPTX branch", () => {
  const pdf = render(
    { type: "pdf", title: "report.pdf", path: "/w/report.pdf" },
    { pdfViewerSource: new ArrayBuffer(4) },
  );
  assert.match(pdf, /PDF-ROUTED/u, "the lazy PDF viewer's fallback proves the pdf branch was taken");
  assert.doesNotMatch(pdf, /PPTX-ROUTED|data-office-preview-pending/u);

  const pptx = render(
    { type: "pptx", title: "deck.pptx", path: "/w/deck.pptx" },
    { pptxPreviewData: new ArrayBuffer(4) },
  );
  assert.match(pptx, /PPTX-ROUTED/u, "the lazy PPTX viewer's fallback proves the pptx branch was taken");
  assert.doesNotMatch(pptx, /PDF-ROUTED|data-office-preview-pending/u);
});

test("docx and xlsx file sources render the macOS Quick Look Office branch and loading state", () => {
  const preview = { dataBase64: Buffer.from("office-bytes").toString("base64"), totalBytes: 12 };
  for (const [path, kind, badge] of [
    ["/w/letter.docx", "docx", "Document"],
    ["/w/book.xlsx", "excel", "Spreadsheet"],
  ] as const) {
    const officePreviewKind = getOfficeFilePreviewKind(path);
    assert.equal(officePreviewKind, kind);

    const pendingHtml = render(
      { type: "file", title: path, path },
      { officePreviewKind, loadingOfficePreview: true, officePreview: null },
    );
    assert.match(pendingHtml, /data-office-preview-pending/u, `${path} mounts the Office loading surface`);

    const readyHtml = render(
      { type: "file", title: path, path },
      { officePreviewKind, officePreview: preview },
    );
    assert.match(readyHtml, new RegExp(`data-office-preview-kind="${kind}"`, "u"));
    assert.match(readyHtml, new RegExp(badge, "u"));
    assert.match(readyHtml, /Open in macOS Quick Look/u);
    assert.doesNotMatch(readyHtml, /PDF-ROUTED|PPTX-ROUTED/u);
  }
});
