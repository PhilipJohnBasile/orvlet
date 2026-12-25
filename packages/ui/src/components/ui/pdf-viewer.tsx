"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Native macOS/Chromium PDF viewer with toolbar paging, zoom, link safety, and region overlay
// (specs/pdf-region-comments.md, specs/macos-native-preview-and-ui-diet.md).

import type { HTMLAttributes, KeyboardEvent as ReactKeyboardEvent } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon, ZoomInIcon, ZoomOutIcon } from "lucide-react";
import { pdfRegionFromDrag, type PdfRegion } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import * as pdfZoom from "@/components/ui/usePdfZoomOverlay.js";
import { ToolbarIconButton } from "@/ToolbarIconButton.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";

const RANGE_CHUNK_BYTES = 256 * 1024;
const MAX_PAGE_SCAN_BYTES = 16 * 1024 * 1024;
const INTRINSIC_PAGE_SIZE: pdfZoom.PdfPageSize = { width: 792, height: 1024 };
const latin1Decoder = new TextDecoder("latin1");

export interface PdfViewerRangeSource {
  totalBytes: number;
  initialData?: Uint8Array;
  requestRange: (offset: number, length: number) => Promise<Uint8Array>;
}

export type PdfViewerSource = string | Blob | ArrayBuffer | Uint8Array | PdfViewerRangeSource;

function isPdfViewerRangeSource(source: PdfViewerSource): source is PdfViewerRangeSource {
  return (
    typeof source === "object" &&
    source !== null &&
    "requestRange" in source &&
    typeof (source as PdfViewerRangeSource).requestRange === "function"
  );
}

export interface PdfViewerLabels {
  loading: string;
  loadError: string;
  noData: string;
  previousPage: string;
  nextPage: string;
  pageInput: string;
  zoomIn: string;
  zoomOut: string;
}

const DEFAULT_LABELS: PdfViewerLabels = {
  loading: "Loading PDF…",
  loadError: "Failed to load PDF",
  noData: "No PDF data",
  previousPage: "Previous page",
  nextPage: "Next page",
  pageInput: "Page number",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
};

export interface PdfViewerProps extends HTMLAttributes<HTMLDivElement> {
  source: PdfViewerSource;
  labels?: Partial<PdfViewerLabels>;
  onLoadError?: (error: Error) => void;
  /** Comment regions to outline on their pages (specs/pdf-region-comments.md). */
  regions?: readonly (PdfRegion & { id?: string })[];
  /** When set, dragging on the page draws a rectangle and reports it as fractions of that page. */
  onRegionDrawn?: (region: PdfRegion) => void;
  /** Shows this page when it changes (for example when a region comment is chosen). */
  requestedPage?: number | null;
}

export function pdfExternalHref(value: unknown): string | null {
  if (typeof value !== "string" || !/^https?:\/\//iu.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}

function countPdfPages(bytes: Uint8Array): number | null {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PAGE_SCAN_BYTES) return null;
  const text = latin1Decoder.decode(bytes);
  const pageMatches = text.match(/\/Type\s*\/Page\b(?!s)/gu);
  if (pageMatches && pageMatches.length > 0) return pageMatches.length;
  const countMatch = /\/Type\s*\/Pages\b[\s\S]{0,240}?\/Count\s+(\d+)/u.exec(text);
  if (countMatch?.[1]) {
    const parsed = Number.parseInt(countMatch[1], 10);
    if (parsed > 0) return parsed;
  }
  return null;
}

function decodeBase64PdfDataUrl(dataUrl: string): Uint8Array<ArrayBuffer> {
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex < 0) throw new Error("Malformed PDF data URL");
  const binary = atob(dataUrl.slice(commaIndex + 1).trim());
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

type ResolvedPdfState =
  | { readonly status: "loading" }
  | { readonly status: "no-data" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly url: string; readonly numPages: number | null };

export function PdfViewer({
  source,
  labels,
  onLoadError,
  regions,
  onRegionDrawn,
  requestedPage,
  className,
  ...props
}: PdfViewerProps) {
  const mergedLabels = { ...DEFAULT_LABELS, ...labels };
  const [resolved, setResolved] = useState<ResolvedPdfState>({ status: "loading" });
  const [pageNumber, setPageNumber] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [displayScale, setDisplayScale] = useState(pdfZoom.DEFAULT_SCALE);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pageViewportRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToTopRef = useRef(false);
  const displayScaleRef = useRef(pdfZoom.DEFAULT_SCALE);
  const pendingZoomAnchorRef = useRef<pdfZoom.PdfZoomAnchor | null>(null);
  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;

  useEffect(() => {
    let cancelled = false;
    let createdObjectUrl: string | null = null;

    setResolved({ status: "loading" });
    setPageNumber(1);
    setPageInput("1");
    setDisplayScale(pdfZoom.DEFAULT_SCALE);
    displayScaleRef.current = pdfZoom.DEFAULT_SCALE;
    pendingScrollToTopRef.current = false;
    pendingZoomAnchorRef.current = null;

    const createTrackedBlobUrl = (blob: Blob): string => {
      const nextUrl = URL.createObjectURL(blob);
      createdObjectUrl = nextUrl;
      return nextUrl;
    };

    const failWith = (rawError: unknown) => {
      if (cancelled) return;
      const error = rawError instanceof Error ? rawError : new Error(String(rawError));
      setResolved({ status: "error" });
      onLoadErrorRef.current?.(error);
    };

    if (typeof source === "string") {
      const trimmed = source.trim();
      if (!trimmed) {
        setResolved({ status: "no-data" });
      } else if (/^data:application\/pdf\b/iu.test(trimmed)) {
        try {
          const bytes = decodeBase64PdfDataUrl(trimmed);
          if (bytes.byteLength === 0) {
            setResolved({ status: "no-data" });
          } else {
            const url = createTrackedBlobUrl(new Blob([bytes], { type: "application/pdf" }));
            setResolved({ status: "ready", url, numPages: countPdfPages(bytes) });
          }
        } catch (error) {
          failWith(error);
        }
      } else {
        const cleanUrl = trimmed.split("#")[0] || trimmed;
        setResolved({ status: "ready", url: cleanUrl, numPages: null });
      }
    } else if (source instanceof Blob) {
      if (source.size === 0) {
        setResolved({ status: "no-data" });
      } else {
        const pdfBlob =
          source.type === "application/pdf" ? source : new Blob([source], { type: "application/pdf" });
        const url = createTrackedBlobUrl(pdfBlob);
        setResolved({ status: "ready", url, numPages: null });
        if (typeof source.arrayBuffer === "function") {
          void source
            .arrayBuffer()
            .then((buffer) => {
              if (cancelled) return;
              const detected = countPdfPages(new Uint8Array(buffer));
              if (detected !== null) {
                setResolved((current) =>
                  current.status === "ready" ? { ...current, numPages: detected } : current,
                );
              }
            })
            .catch(() => undefined);
        }
      }
    } else if (isPdfViewerRangeSource(source)) {
      if (source.totalBytes <= 0) {
        setResolved({ status: "no-data" });
      } else {
        void (async () => {
          const assembled = new Uint8Array(new ArrayBuffer(source.totalBytes));
          let offset = 0;
          if (source.initialData && source.initialData.byteLength > 0) {
            const initialLength = Math.min(source.initialData.byteLength, source.totalBytes);
            assembled.set(source.initialData.subarray(0, initialLength), 0);
            offset = initialLength;
          }
          while (offset < source.totalBytes) {
            const length = Math.min(RANGE_CHUNK_BYTES, source.totalBytes - offset);
            const chunk = await source.requestRange(offset, length);
            if (cancelled) return;
            if (chunk.byteLength === 0) break;
            const copyLen = Math.min(chunk.byteLength, source.totalBytes - offset);
            assembled.set(chunk.subarray(0, copyLen), offset);
            offset += copyLen;
          }
          if (cancelled) return;
          const url = createTrackedBlobUrl(new Blob([assembled], { type: "application/pdf" }));
          setResolved({ status: "ready", url, numPages: countPdfPages(assembled) });
        })().catch(failWith);
      }
    } else {
      // Copy input bytes so caller ArrayBuffer / Uint8Array instances are never mutated or detached.
      const bytes: Uint8Array<ArrayBuffer> =
        source instanceof ArrayBuffer ? new Uint8Array(source.slice(0)) : new Uint8Array(source);
      if (bytes.byteLength === 0) {
        setResolved({ status: "no-data" });
      } else {
        const url = createTrackedBlobUrl(new Blob([bytes], { type: "application/pdf" }));
        setResolved({ status: "ready", url, numPages: countPdfPages(bytes) });
      }
    }

    return () => {
      cancelled = true;
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
      }
    };
  }, [source]);

  const numPages = resolved.status === "ready" ? resolved.numPages : null;
  const documentReady = resolved.status === "ready";

  const goToPage = useCallback(
    (target: number) => {
      if (!documentReady) return;
      const clamped =
        numPages !== null
          ? Math.min(Math.max(1, Math.round(target)), numPages)
          : Math.max(1, Math.round(target));
      setPageInput(String(clamped));
      if (clamped !== pageNumber) {
        pendingZoomAnchorRef.current = null;
        pendingScrollToTopRef.current = true;
        setPageNumber(clamped);
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = 0;
        }
      }
    },
    [documentReady, numPages, pageNumber],
  );

  useEffect(() => {
    if (documentReady && requestedPage && requestedPage >= 1) {
      goToPage(requestedPage);
    }
  }, [documentReady, goToPage, requestedPage]);

  const commitPageInput = useCallback(() => {
    const parsed = Number.parseInt(pageInput.trim(), 10);
    if (Number.isNaN(parsed)) {
      setPageInput(String(pageNumber));
      return;
    }
    goToPage(parsed);
  }, [goToPage, pageInput, pageNumber]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement).tagName === "INPUT") return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        goToPage(pageNumber - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        goToPage(pageNumber + 1);
      }
    },
    [goToPage, pageNumber],
  );

  const [containerHeight, setContainerHeight] = useState(0);

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    const page = pageViewportRef.current;
    if (!documentReady || !container || !page || typeof ResizeObserver === "undefined") return;
    let width = container.clientWidth;
    if (container.clientHeight > 0) setContainerHeight(container.clientHeight);
    let anchor = pdfZoom.capturePdfZoomAnchor(container, page);
    const capture = () => {
      if (width === container.clientWidth) anchor = pdfZoom.capturePdfZoomAnchor(container, page);
    };
    const observer = new ResizeObserver(() => {
      if (container.clientHeight > 0) setContainerHeight(container.clientHeight);
      if (width !== container.clientWidth && anchor && !pendingScrollToTopRef.current) {
        const box = container.getBoundingClientRect();
        pdfZoom.restorePdfZoomAnchor(container, page, {
          ...anchor,
          clientX: box.left + box.width / 2,
          clientY: box.top + box.height / 2,
        });
      }
      pendingScrollToTopRef.current = false;
      width = container.clientWidth;
      capture();
    });
    observer.observe(container);
    container.addEventListener("scroll", capture, { passive: true });
    return () => {
      observer.disconnect();
      container.removeEventListener("scroll", capture);
    };
  }, [displayScale, documentReady, pageNumber]);

  const zoomTo = useCallback((target: number, pointer?: pdfZoom.PdfZoomPointer) => {
    const current = displayScaleRef.current;
    const next = pdfZoom.clampScale(target);
    if (next === current) return;
    const container = scrollContainerRef.current;
    const pageViewport = pageViewportRef.current;
    pendingZoomAnchorRef.current =
      container && pageViewport
        ? pdfZoom.capturePdfZoomAnchor(container, pageViewport, pointer)
        : null;
    displayScaleRef.current = next;
    setDisplayScale(next);
  }, []);

  useLayoutEffect(() => {
    const anchor = pendingZoomAnchorRef.current;
    const container = scrollContainerRef.current;
    const pageViewport = pageViewportRef.current;
    pendingZoomAnchorRef.current = null;
    if (anchor && container && pageViewport) {
      pdfZoom.restorePdfZoomAnchor(container, pageViewport, anchor);
    }
  }, [displayScale]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || !documentReady) return;
    const zoomWithAppleModifier = isAppleKeyboardPlatform();
    const handleWheelZoom = (event: WheelEvent) => {
      const modifierPressed = zoomWithAppleModifier ? event.metaKey : event.ctrlKey;
      if (!modifierPressed) return;
      event.preventDefault();
      if (event.deltaY === 0) return;
      zoomTo(
        displayScaleRef.current * Math.exp(-event.deltaY * pdfZoom.WHEEL_ZOOM_SENSITIVITY),
        event,
      );
    };
    container.addEventListener("wheel", handleWheelZoom, { passive: false });
    return () => container.removeEventListener("wheel", handleWheelZoom);
  }, [documentReady, zoomTo]);

  const controlsDisabled = !documentReady;
  const zoomPercent = Math.round(displayScale * 100);
  const fitBaseHeight =
    containerHeight > 64
      ? Math.min(INTRINSIC_PAGE_SIZE.height, Math.max(420, containerHeight - 32))
      : INTRINSIC_PAGE_SIZE.height;
  const basePageSize: pdfZoom.PdfPageSize = {
    width: Math.round(fitBaseHeight * (INTRINSIC_PAGE_SIZE.width / INTRINSIC_PAGE_SIZE.height)),
    height: fitBaseHeight,
  };
  const pageDisplaySize = pdfZoom.getPdfPageDisplaySize(basePageSize, displayScale);

  return (
    <div
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className={cn(
        "flex h-full min-h-0 flex-col focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        className,
      )}
      {...props}
    >
      <div
        ref={scrollContainerRef}
        className="min-h-0 flex-1 overflow-auto bg-panel [overflow-anchor:none] [scrollbar-gutter:stable]"
      >
        <div className="mx-auto flex min-h-full w-max min-w-full items-center justify-center p-4">
          {resolved.status === "loading" ? (
            <div className="p-3 text-ui-base text-foreground-subtle">{mergedLabels.loading}</div>
          ) : resolved.status === "no-data" ? (
            <div className="p-3 text-ui-base text-foreground-subtle">{mergedLabels.noData}</div>
          ) : resolved.status === "error" ? (
            <div className="p-3 text-ui-base text-destructive" role="alert">
              {mergedLabels.loadError}
            </div>
          ) : (
            <div ref={pageViewportRef} className="relative" style={pageDisplaySize}>
              <iframe
                title="PDF document preview"
                data-testid="native-pdf-iframe"
                data-page={pageNumber}
                data-zoom={zoomPercent}
                src={`${resolved.url}#page=${pageNumber}&zoom=${zoomPercent}&toolbar=0&navpanes=0`}
                className="block size-full rounded-lg border border-card-border bg-card shadow-md"
                onError={() => {
                  const error = new Error(mergedLabels.loadError);
                  setResolved({ status: "error" });
                  onLoadErrorRef.current?.(error);
                }}
              />
              {onRegionDrawn || regions?.length ? (
                <PdfRegionOverlay
                  pageNumber={pageNumber}
                  regions={regions ?? []}
                  onRegionDrawn={onRegionDrawn}
                />
              ) : null}
            </div>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-center gap-1 border-t border-border/60 bg-background px-2 py-1.5">
        <ToolbarIconButton
          label={mergedLabels.previousPage}
          icon={<ChevronLeftIcon className="size-4" aria-hidden="true" />}
          disabled={controlsDisabled || pageNumber <= 1}
          onClick={() => goToPage(pageNumber - 1)}
        />
        <div className="flex items-center gap-1.5 text-ui-base text-foreground-subtle">
          <input
            value={pageInput}
            inputMode="numeric"
            disabled={controlsDisabled}
            aria-label={mergedLabels.pageInput}
            onChange={(event) => setPageInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitPageInput();
              }
            }}
            onBlur={commitPageInput}
            className="h-7 w-10 rounded-lg border border-input-border bg-input px-1 text-center text-ui-base text-foreground transition-colors hover:border-input-border-hover focus-visible:bg-input-focused focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
          />
          <span>/ {numPages ?? "-"}</span>
        </div>
        <ToolbarIconButton
          label={mergedLabels.nextPage}
          icon={<ChevronRightIcon className="size-4" aria-hidden="true" />}
          disabled={controlsDisabled || (numPages !== null && pageNumber >= numPages)}
          onClick={() => goToPage(pageNumber + 1)}
        />

        <div className="mx-1 h-4 w-px bg-border" />

        <ToolbarIconButton
          label={mergedLabels.zoomOut}
          icon={<ZoomOutIcon className="size-4" aria-hidden="true" />}
          disabled={controlsDisabled || displayScale <= pdfZoom.MIN_SCALE}
          onClick={() => zoomTo(displayScale - pdfZoom.ZOOM_STEP)}
        />
        <span className="w-11 text-center text-ui-base text-foreground-subtle tabular-nums">
          {zoomPercent}%
        </span>
        <ToolbarIconButton
          label={mergedLabels.zoomIn}
          icon={<ZoomInIcon className="size-4" aria-hidden="true" />}
          disabled={controlsDisabled || displayScale >= pdfZoom.MAX_SCALE}
          onClick={() => zoomTo(displayScale + pdfZoom.ZOOM_STEP)}
        />
      </div>
    </div>
  );
}

function PdfRegionOverlay({
  pageNumber,
  regions,
  onRegionDrawn,
}: {
  pageNumber: number;
  regions: readonly (PdfRegion & { id?: string })[];
  onRegionDrawn: ((region: PdfRegion) => void) | undefined;
}) {
  const start = useRef<{ x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const point = (event: { clientX: number; clientY: number; currentTarget: HTMLElement }) => {
    const box = event.currentTarget.getBoundingClientRect();
    return {
      x: event.clientX - box.left,
      y: event.clientY - box.top,
      width: box.width,
      height: box.height,
    };
  };
  return (
    <div
      data-testid="pdf-region-overlay"
      className={cn(
        "absolute inset-0 z-10 select-none",
        onRegionDrawn ? "cursor-crosshair" : "pointer-events-none",
      )}
      onPointerDown={(event) => {
        if (!onRegionDrawn) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        const here = point(event);
        start.current = { x: here.x, y: here.y };
        setDrag({ x: here.x, y: here.y, w: 0, h: 0 });
      }}
      onPointerMove={(event) => {
        if (!start.current) return;
        const here = point(event);
        setDrag({
          x: Math.min(start.current.x, here.x),
          y: Math.min(start.current.y, here.y),
          w: Math.abs(here.x - start.current.x),
          h: Math.abs(here.y - start.current.y),
        });
      }}
      onPointerUp={(event) => {
        const origin = start.current;
        start.current = null;
        setDrag(null);
        if (!origin || !onRegionDrawn) return;
        const here = point(event);
        const region = pdfRegionFromDrag(pageNumber, here.width, here.height, origin, {
          x: here.x,
          y: here.y,
        });
        if (region) onRegionDrawn(region);
      }}
    >
      {regions
        .filter((region) => region.page === pageNumber)
        .map((region, index) => (
          <div
            key={region.id ?? index}
            data-testid="pdf-region-box"
            className="absolute border-2 border-input-border-focused bg-input-border-focused/10"
            style={{
              left: `${region.x * 100}%`,
              top: `${region.y * 100}%`,
              width: `${region.w * 100}%`,
              height: `${region.h * 100}%`,
            }}
          />
        ))}
      {drag ? (
        <div
          className="absolute border-2 border-dashed border-foreground"
          style={{ left: drag.x, top: drag.y, width: drag.w, height: drag.h }}
        />
      ) : null}
    </div>
  );
}
