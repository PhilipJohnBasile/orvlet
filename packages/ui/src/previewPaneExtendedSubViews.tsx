// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Document, Multi-IFD TIFF, and Font Specimen views for PreviewPaneExtendedContent
// (specs/file-preview.md, row 3293).

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import type {
  DocumentPreviewResult,
  FontPreviewMetadata,
  TiffPreviewResult,
} from "@orvlet/shared/extended-file-preview";
import { Button } from "@/components/ui/button.js";
import { installDocumentLinkSafety } from "@/lib/officeFilePreview.js";

export { ExtendedArchiveView, ExtendedSqliteView } from "@/previewPaneExtendedDataViews.js";

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MiB`;
}

export function ExtendedDocumentView({
  result,
  onOpenBrowserUrl,
}: {
  result: DocumentPreviewResult;
  onOpenBrowserUrl?: (url: string) => void;
}) {
  const [index, setIndex] = useState(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setIndex(0);
  }, [result]);

  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    return installDocumentLinkSafety(root, onOpenBrowserUrl);
  }, [index, onOpenBrowserUrl, result]);

  if (result.kind === "spreadsheet") {
    const sheet = result.sheets[index] ?? result.sheets[0];
    if (!sheet) return <div className="p-3 text-ui-base text-foreground-subtle">This spreadsheet is empty.</div>;
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="extended-spreadsheet-preview">
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-3 py-1.5 text-ui-xs">
          {result.sheets.map((item, sheetIdx) => (
            <Button
              key={`${item.name ?? "sheet"}-${sheetIdx}`}
              type="button"
              size="sm"
              variant={sheetIdx === index ? "secondary" : "ghost"}
              onClick={() => setIndex(sheetIdx)}
              className="h-6 px-2 text-ui-xs"
            >
              {item.name ?? `Sheet ${sheetIdx + 1}`}
            </Button>
          ))}
          <span className="ml-auto text-foreground-subtle tabular-nums">
            {sheet.rowCount} rows · {sheet.columns} columns{sheet.truncated ? " (truncated)" : ""}
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-3">
          <table className="border-collapse text-ui-sm">
            <tbody>
              {sheet.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {Array.from({ length: sheet.columns }, (_, cIdx) => (
                    <td key={cIdx} className="max-w-80 border border-border px-2 py-1 align-top whitespace-pre-wrap break-words">
                      {row[cIdx] ?? ""}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  const page = result.pages[index] ?? result.pages[0];
  if (!page) return <div className="p-3 text-ui-base text-foreground-subtle">This document has no readable pages.</div>;
  const label = result.navigation === "slide" ? "Slide" : result.navigation === "chapter" ? "Chapter" : "Page";
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="extended-document-preview">
      {result.pages.length > 1 || page.title ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-ui-xs text-foreground-subtle">
          <span className="truncate font-medium text-foreground">{page.title ?? `${label} ${index + 1}`}</span>
          {result.pages.length > 1 ? (
            <div className="flex shrink-0 items-center gap-1 tabular-nums">
              <Button type="button" size="icon-xs" variant="ghost" aria-label={`Previous ${label}`} disabled={index === 0} onClick={() => setIndex((i) => Math.max(0, i - 1))}>
                <ChevronLeftIcon className="size-3.5" />
              </Button>
              <span>{`${index + 1} / ${result.pages.length}`}</span>
              <Button type="button" size="icon-xs" variant="ghost" aria-label={`Next ${label}`} disabled={index >= result.pages.length - 1} onClick={() => setIndex((i) => Math.min(result.pages.length - 1, i + 1))}>
                <ChevronRightIcon className="size-3.5" />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div
        ref={bodyRef}
        className="prose prose-sm dark:prose-invert min-h-0 max-w-none flex-1 overflow-auto p-4 text-foreground [&_table]:border-collapse [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:py-1"
        dangerouslySetInnerHTML={{ __html: page.html }}
      />
    </div>
  );
}

export function ExtendedTiffView({ result }: { result: TiffPreviewResult }) {
  const [pageIndex, setPageIndex] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const page = result.pages[pageIndex] ?? result.pages[0];

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !page) return;
    canvas.width = page.width;
    canvas.height = page.height;
    const ctx = canvas.getContext("2d");
    if (!ctx || typeof ImageData === "undefined") return;
    const clamped = new Uint8ClampedArray(page.rgba.length);
    clamped.set(page.rgba);
    ctx.putImageData(new ImageData(clamped, page.width, page.height), 0, 0);
  }, [page]);

  if (!page) return null;
  const exifEntries = Object.entries(page.exif).filter(([, v]) => Boolean(v));
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="extended-tiff-preview">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-ui-xs text-foreground-subtle tabular-nums">
        <span>
          {`${page.width} × ${page.height} · ${page.bitsPerSample}-bit`}
          {exifEntries.length > 0 ? ` · ${exifEntries.map(([k, v]) => `${k}: ${v}`).join(" · ")}` : ""}
        </span>
        {result.pages.length > 1 ? (
          <div className="flex items-center gap-1">
            <Button type="button" size="icon-xs" variant="ghost" aria-label="Previous IFD page" disabled={pageIndex === 0} onClick={() => setPageIndex((i) => Math.max(0, i - 1))}>
              <ChevronLeftIcon className="size-3.5" />
            </Button>
            <span>{`IFD ${pageIndex + 1} / ${result.pages.length}`}</span>
            <Button type="button" size="icon-xs" variant="ghost" aria-label="Next IFD page" disabled={pageIndex >= result.pages.length - 1} onClick={() => setPageIndex((i) => Math.min(result.pages.length - 1, i + 1))}>
              <ChevronRightIcon className="size-3.5" />
            </Button>
          </div>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
        <canvas ref={canvasRef} className="max-h-full max-w-full object-contain" aria-label={`TIFF page ${pageIndex + 1}`} />
      </div>
    </div>
  );
}

export function ExtendedFontView({
  metadata,
  dataBase64,
  resolvedTheme,
  title,
}: {
  metadata: FontPreviewMetadata;
  dataBase64: string;
  resolvedTheme: "light" | "dark";
  title: string;
}) {
  const srcDoc = useMemo(() => {
    const bg = resolvedTheme === "dark" ? "#121214" : "#ffffff";
    const fg = resolvedTheme === "dark" ? "#f4f4f5" : "#18181b";
    const sample = "The quick brown fox jumps over the lazy dog.";
    const heading = (metadata.fullName ?? metadata.familyName ?? title)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    const sizes = [12, 16, 24, 40, 64]
      .map((sz) => `<p style="font-size:${sz}px"><small>${sz} px</small>${sample}</p>`)
      .join("");
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>@font-face{font-family:preview;src:url('data:${metadata.mimeType};base64,${dataBase64}')}html{color-scheme:${resolvedTheme};background:${bg};color:${fg}}body{margin:0;padding:24px;font-family:preview,sans-serif;overflow-wrap:anywhere}h1{font-size:32px;font-weight:normal;margin-top:0}p{line-height:1.4}small{font:12px monospace;display:block;opacity:.6;margin-bottom:4px}</style></head><body><h1>${heading}</h1><p style="font-size:22px">ABCDEFGHIJKLMNOPQRSTUVWXYZ<br>abcdefghijklmnopqrstuvwxyz<br>0123456789 !?&amp;@#%(){}[]</p>${sizes}</body></html>`;
  }, [dataBase64, metadata.familyName, metadata.fullName, metadata.mimeType, resolvedTheme, title]);

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="extended-font-preview">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 text-ui-xs text-foreground-subtle">
        <span className="font-medium text-foreground">{metadata.fullName ?? metadata.familyName ?? title}</span>
        <span>{metadata.format.toUpperCase()}</span>
        {metadata.subfamilyName ? <span>{metadata.subfamilyName}</span> : null}
        {metadata.glyphCount !== null ? <span>{`${metadata.glyphCount.toLocaleString()} glyphs`}</span> : null}
        <span className="ml-auto tabular-nums">{formatBytes(metadata.byteLength)}</span>
      </div>
      <iframe title={title} srcDoc={srcDoc} sandbox="" className="min-h-0 w-full flex-1 border-0" />
    </div>
  );
}
