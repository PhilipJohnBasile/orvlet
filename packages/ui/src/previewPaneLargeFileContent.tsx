// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Streaming >256 KiB read-only large-file viewer (specs/file-preview.md, row 3299).
// Paints the initial 256 KiB slice immediately and streams remaining chunks via IFileService.readFileRange
// into a virtualized line list without blocking the UI thread or breaking 2 MiB Edit eligibility.

import { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { FileTextSlice } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { emptyTextIndex, initialTextIndex, MAX_DISPLAY_LINES, readTextLine } from "./lib/largeTextIndex.js";
import { streamTextPreview } from "./lib/largeTextStream.js";
import { cn } from "@/components/lib/utils.js";

/** Hard ceiling for the streaming read-only large-file viewer. */
export const LARGE_TEXT_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

export interface PreviewPaneLargeFileContentProps {
  path: string;
  initialSlice: FileTextSlice;
  readFileRange: (params: { path: string; offset: number; length: number }) => Promise<Uint8Array>;
  wrapLongLines: boolean;
  fontSizePx?: number;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function splitLargeTextLines(text: string, limit?: number): string[] {
  return text ? text.replace(/\r?\n$/u, "").split(/\r\n|\n|\r/u, limit) : [];
}

export function PreviewPaneLargeFileContent({
  path,
  initialSlice,
  readFileRange,
  wrapLongLines,
  fontSizePx = 13,
}: PreviewPaneLargeFileContentProps) {
  const first = useMemo(() => initialTextIndex(initialSlice.content), [initialSlice.content]);
  const [index, setIndex] = useState(first);
  const [loadedBytes, setLoadedBytes] = useState(initialSlice.bytesRead);
  const [streaming, setStreaming] = useState(initialSlice.truncated);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const parentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setIndex(first);
    setLoadedBytes(initialSlice.bytesRead);
    setStreaming(initialSlice.truncated);
    setStreamError(null);
    setCopied(false);
    if (!initialSlice.truncated) return;

    const controller = new AbortController();
    const { signal } = controller;
    // Re-read an incomplete initial code point with the same decoder as subsequent ranges.
    const replay = initialSlice.content.endsWith("\uFFFD");
    let lastPaint = performance.now();
    const end = Math.min(initialSlice.totalBytes, LARGE_TEXT_PREVIEW_MAX_BYTES);
    void streamTextPreview({
      path, signal, readFileRange, end,
      offset: initialSlice.offset + (replay ? 0 : initialSlice.bytesRead),
      index: replay ? emptyTextIndex : first,
      onPage(next, offset) {
        // A fast disk can return several ranges per frame. Publish only useful intermediate states.
        const now = performance.now();
        if (offset < end && now - lastPaint < 32) return;
        lastPaint = now;
        setIndex(next);
        setLoadedBytes(offset);
      },
    }).catch((error: unknown) => {
      if (!signal.aborted) {
        setStreamError(error instanceof Error ? error.message : "Could not finish streaming this file.");
      }
    }).finally(() => {
      if (!signal.aborted) setStreaming(false);
    });
    return () => controller.abort();
  }, [first, initialSlice, path, readFileRange]);

  const lineCount = Math.min(index.lineCount, MAX_DISPLAY_LINES);
  const linesTruncated = index.lineCount - lineCount;

  const virtualizer = useVirtualizer({
    count: lineCount,
    getScrollElement: () => parentRef.current,
    estimateSize: () => Math.max(20, Math.round(fontSizePx * 1.55)),
    overscan: 20,
  });

  const handleCopyAll = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(index.pages.map((page) => page.text).join("")).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  if (streamError) {
    return (
      <div className="p-3 text-ui-base text-destructive" role="alert" data-testid="large-file-error">
        {streamError}
      </div>
    );
  }

  const virtualItems = virtualizer.getVirtualItems();
  const displayRows =
    virtualItems.length > 0
      ? virtualItems
      : Array.from({ length: Math.min(80, lineCount) }, (_, index) => ({
          index,
          start: index * Math.max(20, Math.round(fontSizePx * 1.55)),
        }));

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background"
      data-testid="large-file-preview"
      data-streaming={streaming ? "true" : "false"}
    >
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-ui-xs text-foreground-subtle tabular-nums"
        role="status"
      >
        <span>
          {streaming
            ? `Streaming large file… ${formatByteSize(loadedBytes)} / ${formatByteSize(initialSlice.totalBytes)}`
            : `${lineCount.toLocaleString()} lines · ${formatByteSize(initialSlice.totalBytes)} · Read-only`}
          {linesTruncated > 0 ? ` (${linesTruncated.toLocaleString()} more lines omitted)` : ""}
        </span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={streaming}
          onClick={handleCopyAll}
          data-testid="large-file-copy"
          className="h-6 px-2 text-ui-xs"
        >
          {copied ? "Copied" : "Copy all"}
        </Button>
      </div>
      <div
        ref={parentRef}
        className="min-h-0 flex-1 overflow-auto font-mono"
        style={{ fontSize: `${fontSizePx}px`, lineHeight: 1.55 }}
      >
        <div
          className="relative w-full"
          style={{
            height: `${Math.max(virtualizer.getTotalSize(), displayRows.length * Math.max(20, Math.round(fontSizePx * 1.55)))}px`,
          }}
        >
          {displayRows.map((item) => (
            <div
              key={item.index}
              data-line-number={item.index + 1}
              className={cn(
                "absolute top-0 left-0 flex w-full px-3",
                wrapLongLines ? "whitespace-pre-wrap break-all" : "whitespace-pre",
              )}
              style={{ transform: `translateY(${item.start}px)` }}
            >
              <span className="mr-3 inline-block w-12 shrink-0 select-none text-right text-foreground-subtlest tabular-nums">
                {item.index + 1}
              </span>
              <span className="min-w-0 flex-1 text-foreground">{readTextLine(index, item.index)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
