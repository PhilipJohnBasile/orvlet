"use client";

import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileDownIcon,
  Loader2Icon,
  MousePointer2Icon,
  PresentationIcon,
  PrinterIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { PopoverAnchor } from "@/components/ui/popover.js";
import { PptxSelectionActionBar } from "@/components/ui/pptx-selection-action-bar.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { PptxReferencePreviewNavigation } from "@/lib/codeViewer.js";
import { installDocumentLinkSafety, sanitizeDocumentHref } from "@/lib/officeFilePreview.js";
import {
  createPptxElementReference,
  dispatchPptxElementReferenceAddToChat,
  sha256Fingerprint,
  type PptxElementReferenceSource,
} from "@/lib/pptxElementReference.js";
import { logger } from "@/logger.js";
import {
  formatOfficeByteSize,
  pptxRendererPreviewEngine,
} from "@/presentation/pptxRendererPreviewEngine.js";
import type { PresentationPrintHost } from "@/presentation/presentationPdfPrintExport.js";
import {
  PPTX_MAX_ZOOM_PERCENT,
  PPTX_MIN_ZOOM_PERCENT,
  PPTX_ZOOM_STEP_PERCENT,
  clampPresentationPageNumber,
  clampPresentationZoomPercent,
} from "@/presentation/presentationPreviewControls.js";
import type {
  PresentationPageElement,
  PresentationPreviewDocument,
} from "@/presentation/types.js";
import {
  triggerMacosOpenDefaultApp,
  triggerMacosQuickLook,
} from "@/previewPaneOfficeLegacyDocContent.js";

export interface PptxPreviewViewerLabels {
  loading: string;
  loadError: string;
  noSlides: string;
  previousPage: string;
  nextPage: string;
  pageInput: string;
  zoomIn: string;
  zoomOut: string;
  thumbnails: string;
  thumbnail: (pageNumber: number) => string;
  exportPdf: string;
  exportingPdf: string;
  exportPdfSuccess: (path: string) => string;
  exportPdfFailed: string;
  print?: string;
  printing?: string;
  printFailed?: string;
  selectElement: string;
  exitElementSelection: string;
  aiEdit: string;
  commentPlaceholder: string;
  cancelAiEdit: string;
  addToConversation: string;
  referencedPageMissing: (pageNumber: number) => string;
  referencedSourceChanged: (pageNumber: number) => string;
}

function escapePrintTitle(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function buildStandaloneSlidePrintHtml(
  hostDocument: Document,
  title: string,
  pageSize: { width: number; height: number },
): string {
  const styleText =
    hostDocument.head.querySelector("[data-orvlet-pptx-print-style]")?.textContent ?? "";
  const hostMarkup =
    hostDocument.body.querySelector("[data-orvlet-pptx-print-host]")?.outerHTML ?? "";
  const width = `${Number(pageSize.width.toFixed(2))}px`;
  const height = `${Number(pageSize.height.toFixed(2))}px`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapePrintTitle(title)}</title><style>*{box-sizing:border-box;print-color-adjust:exact;-webkit-print-color-adjust:exact;}html,body{margin:0;padding:0;background:#ffffff;color:#18181b;font-family:-apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;}[data-orvlet-pptx-print-host]{position:static !important;transform:none !important;}[data-orvlet-pptx-print-page]{width:${width};height:${height};position:relative;overflow:hidden;break-after:page;page-break-after:always;}[data-orvlet-pptx-print-page]:last-child{break-after:auto;page-break-after:auto;}@page{size:${width} ${height};margin:0;}${styleText}</style></head><body>${hostMarkup}</body></html>`;
}

function isSameElement(
  left: PresentationPageElement | null | undefined,
  right: PresentationPageElement | null | undefined,
): boolean {
  return Boolean(
    left &&
      right &&
      left.nodeId === right.nodeId &&
      left.nodeType === right.nodeType &&
      left.rowIndex === right.rowIndex &&
      left.cellIndex === right.cellIndex,
  );
}

function SlideMount({
  document,
  pageIndex,
  scale,
  onNavigate,
  onOpenBrowserUrl,
  selectionMode = false,
  elements = [],
  selectedElement = null,
  onSelectElement,
}: {
  document: PresentationPreviewDocument;
  pageIndex: number;
  scale: number;
  onNavigate?: (pageIndex: number) => void;
  onOpenBrowserUrl?: (url: string) => void;
  selectionMode?: boolean;
  elements?: readonly PresentationPageElement[];
  selectedElement?: PresentationPageElement | null;
  onSelectElement?: (element: PresentationPageElement) => void;
}) {
  const mountRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const handle = document.renderPage(pageIndex, mount, {
      onNavigate: (target) => {
        if (target.pageIndex !== undefined) {
          onNavigate?.(target.pageIndex);
          return;
        }
        const safeUrl = sanitizeDocumentHref(target.url);
        if (safeUrl && !safeUrl.startsWith("#")) onOpenBrowserUrl?.(safeUrl);
      },
    });
    const disposeLinks = installDocumentLinkSafety(mount, onOpenBrowserUrl);
    return () => {
      disposeLinks();
      handle.dispose();
      mount.replaceChildren();
    };
  }, [document, onNavigate, onOpenBrowserUrl, pageIndex]);

  return (
    <div
      className="relative shrink-0 overflow-hidden rounded-lg border border-border bg-card shadow-md"
      style={{
        width: Math.round(document.pageSize.width * scale),
        height: Math.round(document.pageSize.height * scale),
      }}
    >
      <div
        className="absolute top-0 left-0 origin-top-left text-foreground"
        style={{
          width: document.pageSize.width,
          height: document.pageSize.height,
          transform: `scale(${scale})`,
        }}
      >
        <div ref={mountRef} className="absolute inset-0" data-orvlet-pptx-render-surface="true" />
        {selectionMode ? (
          <div className="pointer-events-none absolute inset-0" data-pptx-element-selection-overlay="true">
            {elements.map((element) => {
              const key = `${element.nodeId}:${element.nodeType}:${element.rowIndex ?? ""}:${element.cellIndex ?? ""}`;
              const selected = isSameElement(selectedElement, element);
              const button = (
                <button
                  key={key}
                  type="button"
                  aria-pressed={selected}
                  aria-label={element.text || element.nodeName || element.nodeType}
                  className={cn(
                    "pointer-events-auto absolute border outline-none transition-colors",
                    selected
                      ? "border-primary bg-accent/30"
                      : "border-transparent bg-transparent hover:border-primary hover:bg-accent/20",
                  )}
                  style={{
                    left: element.bounds.x,
                    top: element.bounds.y,
                    width: element.bounds.width,
                    height: element.bounds.height,
                  }}
                  onClick={() => onSelectElement?.(element)}
                />
              );
              return selected ? (
                <PopoverAnchor key={`anchor:${key}`} asChild>
                  {button}
                </PopoverAnchor>
              ) : (
                button
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function PptxPreviewViewer({
  data,
  labels,
  onOpenBrowserUrl,
  className,
  fileName,
  referenceSource,
  referenceNavigation,
  referenceNavigationReady = true,
}: {
  data: ArrayBuffer;
  labels: PptxPreviewViewerLabels;
  onOpenBrowserUrl?: (url: string) => void;
  className?: string;
  fileName?: string;
  referenceSource?: PptxElementReferenceSource;
  referenceNavigation?: PptxReferencePreviewNavigation;
  referenceNavigationReady?: boolean;
}) {
  const [presentation, setPresentation] = useState<{
    generation: number;
    document: PresentationPreviewDocument;
    sourceFingerprint: string;
  } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [zoomPercent, setZoomPercent] = useState(100);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [printingDocument, setPrintingDocument] = useState(false);
  const [previewViewport, setPreviewViewport] = useState<HTMLElement | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedElement, setSelectedElement] = useState<PresentationPageElement | null>(null);
  const [aiEditDraft, setAiEditDraft] = useState<{ selectedText?: string } | null>(null);
  const [addingReference, setAddingReference] = useState(false);

  const generationRef = useRef(0);
  const appliedRequestIdRef = useRef<string | null>(null);
  const platform = useOptionalPlatform();
  const canExportPdf = Boolean(platform?.printPageToPdf && platform?.saveFile);
  const canPrintDocument = Boolean(platform?.printDocument);
  const document = presentation?.document ?? null;

  const localPath = (referenceSource?.sourcePath ?? fileName ?? "").trim();
  const displayName = localPath.split(/[\\/]/u).pop()?.trim() || "Presentation.pptx";
  const byteSizeLabel = formatOfficeByteSize(data.byteLength);
  const canQuickLook = localPath.length > 0 && Boolean(platform?.localFileAction || platform?.previewLocalFile);
  const canOpenDefault = localPath.length > 0 && Boolean(platform?.localFileAction || platform?.openExternalFile);

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    let cancelled = false;
    let opened: PresentationPreviewDocument | null = null;
    setPresentation(null);
    setLoadError(false);
    setPageNumber(1);
    setPageInput("1");
    setZoomPercent(100);
    setSelectionMode(false);
    setSelectedElement(null);
    setAiEditDraft(null);

    void Promise.all([sha256Fingerprint(data), pptxRendererPreviewEngine.open(data)])
      .then(([sourceFingerprint, nextDocument]) => {
        opened = nextDocument;
        if (cancelled || generation !== generationRef.current) {
          nextDocument.dispose();
          return;
        }
        setPresentation({ generation, document: nextDocument, sourceFingerprint });
      })
      .catch((error: unknown) => {
        if (cancelled || generation !== generationRef.current) return;
        logger.error("[PptxPreviewViewer] Presentation inspection failed", error);
        setLoadError(true);
      });

    return () => {
      cancelled = true;
      if (generation === generationRef.current) generationRef.current += 1;
      opened?.dispose();
    };
  }, [data]);

  const goToPage = useCallback(
    (target: number) => {
      if (!document || document.pageCount === 0) return;
      const nextPage = clampPresentationPageNumber(target, document.pageCount);
      setPageNumber(nextPage);
      setPageInput(String(nextPage));
    },
    [document],
  );

  const commitPageInput = useCallback(() => {
    const parsed = Number.parseInt(pageInput.trim(), 10);
    if (Number.isNaN(parsed)) {
      setPageInput(String(pageNumber));
      return;
    }
    goToPage(parsed);
  }, [goToPage, pageInput, pageNumber]);

  useEffect(() => {
    if (!referenceNavigation) return;
    setSelectionMode(false);
    setSelectedElement(null);
    setAiEditDraft(null);
    if (!referenceNavigationReady || !document || appliedRequestIdRef.current === referenceNavigation.requestId) {
      return;
    }
    appliedRequestIdRef.current = referenceNavigation.requestId;
    const targetPage = referenceNavigation.pageIndex + 1;
    if (
      !Number.isInteger(referenceNavigation.pageIndex) ||
      referenceNavigation.pageIndex < 0 ||
      referenceNavigation.pageIndex >= document.pageCount
    ) {
      toast(labels.referencedPageMissing(targetPage));
      return;
    }
    goToPage(targetPage);
    if (presentation?.sourceFingerprint !== referenceNavigation.expectedSourceFingerprint) {
      toast(labels.referencedSourceChanged(targetPage));
    }
  }, [document, goToPage, labels, presentation?.sourceFingerprint, referenceNavigation, referenceNavigationReady]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement;
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) return;
      if (event.key === "Escape" && selectionMode) {
        event.preventDefault();
        if (aiEditDraft) setAiEditDraft(null);
        else {
          setSelectionMode(false);
          setSelectedElement(null);
        }
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        goToPage(pageNumber - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        goToPage(pageNumber + 1);
      }
    },
    [aiEditDraft, goToPage, pageNumber, selectionMode],
  );

  const handleExportPdf = useCallback(async () => {
    if (!document || exportingPdf || printingDocument || !platform?.printPageToPdf || !platform.saveFile) return;
    setExportingPdf(true);
    let printHost: PresentationPrintHost | null = null;
    try {
      const { renderPresentationToPrintHost } = await import("@/presentation/presentationPdfPrintExport.js");
      printHost = await renderPresentationToPrintHost(document, window.document);
      const printResult = await platform.printPageToPdf();
      printHost.dispose();
      printHost = null;
      if (!printResult.success || !printResult.data) throw new Error(printResult.error ?? "print_failed");
      const suggestedName = /\.(pptx?|ppsx?)$/iu.test(displayName)
        ? displayName.replace(/\.(pptx?|ppsx?)$/iu, ".pdf")
        : `${displayName}.pdf`;
      const saveResult = await platform.saveFile({ data: printResult.data, suggestedName });
      if (!saveResult.canceled) {
        if (!saveResult.success || !saveResult.path) throw new Error(saveResult.error ?? "save_failed");
        toast(labels.exportPdfSuccess(saveResult.path));
      }
    } catch (error) {
      logger.error("[PptxPreviewViewer] Presentation PDF export failed", error);
      toast(labels.exportPdfFailed);
    } finally {
      printHost?.dispose();
      setExportingPdf(false);
    }
  }, [displayName, document, exportingPdf, labels, platform, printingDocument]);

  const handlePrintDocument = useCallback(async () => {
    if (!document || printingDocument || exportingPdf || !platform?.printDocument) return;
    setPrintingDocument(true);
    let printHost: PresentationPrintHost | null = null;
    try {
      const { renderPresentationToPrintHost } = await import("@/presentation/presentationPdfPrintExport.js");
      printHost = await renderPresentationToPrintHost(document, window.document);
      const html = buildStandaloneSlidePrintHtml(window.document, displayName, document.pageSize);
      printHost.dispose();
      printHost = null;
      const result = await platform.printDocument({ title: displayName, html });
      if (!result.success && !result.cancelled) {
        throw new Error(result.error ?? "print_failed");
      }
    } catch (error) {
      logger.error("[PptxPreviewViewer] Presentation native print failed", error);
      toast(labels.printFailed ?? "Print failed");
    } finally {
      printHost?.dispose();
      setPrintingDocument(false);
    }
  }, [displayName, document, exportingPdf, labels.printFailed, platform, printingDocument]);

  const handleAddToConversation = useCallback(
    (comment: string) => {
      if (!selectedElement || !presentation || !referenceSource || !aiEditDraft || addingReference) return;
      const trimmed = comment.trim();
      const generation = generationRef.current;
      setAddingReference(true);
      void createPptxElementReference({
        element: selectedElement,
        ...aiEditDraft,
        ...(trimmed ? { comment: trimmed } : {}),
        ...referenceSource,
        sourceFingerprint: presentation.sourceFingerprint,
      })
        .then((reference) => {
          if (generation !== generationRef.current) return;
          dispatchPptxElementReferenceAddToChat(reference);
          setAiEditDraft(null);
        })
        .catch((error: unknown) => logger.error("[PptxPreviewViewer] Element reference creation failed", error))
        .finally(() => {
          if (generation === generationRef.current) setAddingReference(false);
        });
    },
    [addingReference, aiEditDraft, presentation, referenceSource, selectedElement],
  );

  if (loadError) {
    return <div className="p-3 text-ui-base text-destructive">{labels.loadError}</div>;
  }
  if (!document) {
    return <div className="p-3 text-ui-base text-foreground-subtle">{labels.loading}</div>;
  }

  const pageIndex = pageNumber - 1;
  const pageElements = selectionMode && document.pageCount > 0 ? document.getPageElements(pageIndex) : [];

  return (
    <div
      tabIndex={0}
      onKeyDown={handleKeyDown}
      data-testid="macos-office-preview-pptx"
      className={cn("flex h-full min-h-0 flex-col bg-background outline-none", className)}
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-surface px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <PresentationIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden />
          <span className="truncate text-ui-base font-medium text-foreground">{displayName}</span>
          <Badge variant="secondary">Presentation</Badge>
          <span className="font-mono text-ui-xs text-foreground-subtlest tabular-nums">{byteSizeLabel}</span>
          {document.pageCount > 0 ? (
            <span className="text-ui-xs text-foreground-subtle tabular-nums">{document.pageCount} slide(s)</span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="default"
            data-testid="office-open-quick-look"
            disabled={!canQuickLook}
            onClick={() => void triggerMacosQuickLook(platform, localPath)}
          >
            <EyeIcon className="size-4" />
            Open in macOS Quick Look
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="office-open-default-app"
            disabled={!canOpenDefault}
            onClick={() => void triggerMacosOpenDefaultApp(platform, localPath)}
          >
            <ExternalLinkIcon className="size-4" />
            Open in Default App
          </Button>
        </div>
      </header>

      {document.pageCount === 0 ? (
        <div className="p-4 text-ui-sm text-foreground-subtle" data-testid="office-quick-look-fallback">
          {data.byteLength === 0
            ? labels.noSlides
            : "Open in macOS Quick Look or Keynote to view slide layouts, animations, and speaker notes."}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <aside
            aria-label={labels.thumbnails}
            className="w-24 shrink-0 overflow-y-auto border-r border-border bg-surface p-2 sm:w-28"
          >
            <div className="flex flex-col gap-1.5">
              {Array.from({ length: document.pageCount }, (_, idx) => {
                const selected = idx === pageIndex;
                return (
                  <button
                    key={idx}
                    type="button"
                    aria-current={selected ? "page" : undefined}
                    aria-label={labels.thumbnail(idx + 1)}
                    onClick={() => goToPage(idx + 1)}
                    className={cn(
                      "flex w-full items-center justify-between rounded-md border px-2 py-1.5 text-ui-xs transition-colors",
                      selected
                        ? "border-border-hover bg-selected font-medium text-foreground"
                        : "border-transparent text-foreground-subtle hover:bg-hover hover:text-foreground",
                    )}
                  >
                    <span>Slide</span>
                    <span className="tabular-nums">{idx + 1}</span>
                  </button>
                );
              })}
            </div>
          </aside>

          <div className="flex min-w-0 flex-1 flex-col">
            <div ref={setPreviewViewport} className="min-h-0 flex-1 overflow-auto">
              <div className="grid min-h-full min-w-full place-items-center p-4">
                <PptxSelectionActionBar
                  open={selectionMode && selectedElement !== null}
                  boundary={previewViewport}
                  label={labels.aiEdit}
                  commentPlaceholder={labels.commentPlaceholder}
                  cancelLabel={labels.cancelAiEdit}
                  addToConversationLabel={labels.addToConversation}
                  editing={aiEditDraft !== null}
                  disabled={addingReference}
                  onAiEdit={() => setAiEditDraft(selectedElement?.text ? { selectedText: selectedElement.text } : {})}
                  onCancelAiEdit={() => setAiEditDraft(null)}
                  onAddToConversation={handleAddToConversation}
                  onExitSelection={() => {
                    setSelectionMode(false);
                    setSelectedElement(null);
                    setAiEditDraft(null);
                  }}
                >
                  <SlideMount
                    document={document}
                    pageIndex={pageIndex}
                    scale={Math.max(0.25, (zoomPercent / 100) * 0.65)}
                    selectionMode={selectionMode}
                    elements={pageElements}
                    selectedElement={selectedElement}
                    onSelectElement={(element) => {
                      setAiEditDraft(null);
                      setSelectedElement(element);
                    }}
                    onNavigate={(targetIdx) => goToPage(targetIdx + 1)}
                    onOpenBrowserUrl={onOpenBrowserUrl}
                  />
                </PptxSelectionActionBar>
              </div>
            </div>

            <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-center gap-1 border-t border-border bg-surface px-2 py-1.5 text-ui-base">
              {referenceSource ? (
                <Button
                  type="button"
                  size="sm"
                  variant={selectionMode ? "secondary" : "ghost"}
                  aria-pressed={selectionMode}
                  aria-label={selectionMode ? labels.exitElementSelection : labels.selectElement}
                  onClick={() => {
                    setSelectionMode((current) => !current);
                    setSelectedElement(null);
                    setAiEditDraft(null);
                  }}
                >
                  <MousePointer2Icon className="size-4" />
                  {selectionMode ? labels.exitElementSelection : labels.selectElement}
                </Button>
              ) : null}
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={labels.previousPage}
                disabled={pageNumber <= 1}
                onClick={() => goToPage(pageNumber - 1)}
              >
                <ChevronLeftIcon />
              </Button>
              <Input
                type="text"
                inputMode="numeric"
                aria-label={labels.pageInput}
                value={pageInput}
                onChange={(event) => setPageInput(event.target.value)}
                onBlur={commitPageInput}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    commitPageInput();
                    event.currentTarget.blur();
                  }
                }}
                className="h-7 w-12 text-center text-mobile-input-safe tabular-nums md:text-ui-base"
              />
              <span className="min-w-10 text-center text-foreground-subtle tabular-nums">/ {document.pageCount}</span>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={labels.nextPage}
                disabled={pageNumber >= document.pageCount}
                onClick={() => goToPage(pageNumber + 1)}
              >
                <ChevronRightIcon />
              </Button>
              <div className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={labels.zoomOut}
                disabled={zoomPercent <= PPTX_MIN_ZOOM_PERCENT}
                onClick={() => setZoomPercent((c) => clampPresentationZoomPercent(c - PPTX_ZOOM_STEP_PERCENT))}
              >
                <ZoomOutIcon />
              </Button>
              <span className="w-12 text-center text-foreground-subtle tabular-nums">{zoomPercent}%</span>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={labels.zoomIn}
                disabled={zoomPercent >= PPTX_MAX_ZOOM_PERCENT}
                onClick={() => setZoomPercent((c) => clampPresentationZoomPercent(c + PPTX_ZOOM_STEP_PERCENT))}
              >
                <ZoomInIcon />
              </Button>
              {canExportPdf || canPrintDocument ? (
                <>
                  <div className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
                  {canExportPdf ? (
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={exportingPdf ? labels.exportingPdf : labels.exportPdf}
                      disabled={exportingPdf || printingDocument}
                      onClick={() => void handleExportPdf()}
                    >
                      {exportingPdf ? <Loader2Icon className="animate-spin" /> : <FileDownIcon />}
                    </Button>
                  ) : null}
                  {canPrintDocument ? (
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      data-testid="pptx-print-document"
                      aria-label={
                        printingDocument
                          ? (labels.printing ?? "Printing…")
                          : (labels.print ?? "Print…")
                      }
                      title={labels.print ?? "Print…"}
                      disabled={printingDocument || exportingPdf}
                      onClick={() => void handlePrintDocument()}
                    >
                      {printingDocument ? <Loader2Icon className="animate-spin" /> : <PrinterIcon />}
                    </Button>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
