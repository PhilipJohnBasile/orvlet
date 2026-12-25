// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// macOS Quick Look Office preview surface and legacy Word document adapter
// (specs/macos-native-preview-and-ui-diet.md).

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ExternalLinkIcon, EyeIcon, FileSpreadsheetIcon, FileTextIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { installDocumentLinkSafety } from "@/lib/officeFilePreview.js";
import {
  formatOfficeByteSize,
  inspectOfficeContainerAsync,
  inspectOfficeContainerSync,
  type OfficeContainerSummary,
} from "@/presentation/pptxRendererPreviewEngine.js";

export interface MacosOfficeQuickLookSurfaceProps {
  readonly buffer: ArrayBuffer;
  readonly errorMessage: string;
  readonly kind: "excel" | "docx" | "doc";
  readonly isDark?: boolean;
  readonly onOpenBrowserUrl?: (url: string) => void;
  readonly sheetTabsLabel?: string;
  readonly sourcePath: string;
}

export async function triggerMacosQuickLook(
  platform: ReturnType<typeof useOptionalPlatform>,
  filePath: string,
): Promise<void> {
  const normalized = filePath.trim();
  if (!normalized || !platform) return;
  try {
    if (platform.localFileAction) {
      const result = await platform.localFileAction("quick-look", normalized);
      if (!result.ok) toast(result.error || "Could not open Quick Look");
      return;
    }
    if (platform.previewLocalFile) {
      const result = await platform.previewLocalFile(normalized);
      if (!result.ok) toast(result.error || "Could not open Quick Look");
    }
  } catch {
    toast("Could not open Quick Look");
  }
}

export async function triggerMacosOpenDefaultApp(
  platform: ReturnType<typeof useOptionalPlatform>,
  filePath: string,
): Promise<void> {
  const normalized = filePath.trim();
  if (!normalized || !platform) return;
  try {
    if (platform.localFileAction) {
      const result = await platform.localFileAction("open", normalized);
      if (!result.ok) toast(result.error || "Could not open file in default application");
      return;
    }
    if (platform.openExternalFile) {
      const result = await platform.openExternalFile(normalized);
      if (!result.success) toast(result.error || "Could not open file in default application");
    }
  } catch {
    toast("Could not open file in default application");
  }
}

export function MacosOfficeQuickLookSurface({
  buffer,
  kind,
  onOpenBrowserUrl,
  sheetTabsLabel = "Worksheets",
  sourcePath,
}: MacosOfficeQuickLookSurfaceProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const platform = useOptionalPlatform();
  const initialSummary = useMemo(() => inspectOfficeContainerSync(buffer), [buffer]);
  const [asyncSummary, setAsyncSummary] = useState<OfficeContainerSummary | null>(null);
  const [activeSheetIndex, setActiveSheetIndex] = useState(0);
  const [quickLookThumbnail, setQuickLookThumbnail] = useState<{
    dataUrl: string;
    width?: number;
    height?: number;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setAsyncSummary(null);
    setActiveSheetIndex(0);
    void inspectOfficeContainerAsync(buffer, kind).then((next) => {
      if (!cancelled) setAsyncSummary(next);
    });
    return () => {
      cancelled = true;
    };
  }, [buffer, kind]);

  useEffect(() => {
    let cancelled = false;
    setQuickLookThumbnail(null);
    const normalizedPath = sourcePath.trim();
    const requestThumbnail = platform?.getLocalQuickLookThumbnail;
    if (
      !requestThumbnail ||
      !normalizedPath.startsWith("/") ||
      normalizedPath.includes("\0")
    ) {
      return undefined;
    }
    void requestThumbnail({ path: normalizedPath, maxEdgePx: 512 })
      .then((result) => {
        if (
          cancelled ||
          !result?.ok ||
          typeof result.dataUrl !== "string" ||
          !result.dataUrl.startsWith("data:image/png;base64,")
        ) {
          return;
        }
        setQuickLookThumbnail({
          dataUrl: result.dataUrl,
          ...(typeof result.width === "number" && result.width > 0 ? { width: result.width } : {}),
          ...(typeof result.height === "number" && result.height > 0 ? { height: result.height } : {}),
        });
      })
      .catch(() => {
        if (!cancelled) setQuickLookThumbnail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [platform?.getLocalQuickLookThumbnail, sourcePath]);

  useEffect(() => {
    const root = rootRef.current;
    return root ? installDocumentLinkSafety(root, onOpenBrowserUrl) : undefined;
  }, [onOpenBrowserUrl]);

  const summary = asyncSummary ?? initialSummary;
  const pathSegments = sourcePath.split(/[\\/]/u).filter(Boolean);
  const fileName = pathSegments.at(-1)?.trim() || sourcePath || "Untitled";
  const shortDisplayPath =
    pathSegments.length >= 2
      ? `${pathSegments.at(-2)}/${pathSegments.at(-1)}`
      : sourcePath;
  const badgeLabel = kind === "excel" ? "Spreadsheet" : "Document";
  const byteSizeLabel = formatOfficeByteSize(buffer.byteLength);
  const hasPath = sourcePath.trim().length > 0;
  const canQuickLook = hasPath && Boolean(platform?.localFileAction || platform?.previewLocalFile);
  const canOpenDefault = hasPath && Boolean(platform?.localFileAction || platform?.openExternalFile);
  const Icon = kind === "excel" ? FileSpreadsheetIcon : FileTextIcon;
  const worksheetTotal = Math.max(summary.sheetNames.length, summary.worksheetCount);
  const structureText =
    kind === "excel" && worksheetTotal > 0
      ? `${worksheetTotal} ${worksheetTotal === 1 ? "worksheet" : "worksheets"}`
      : summary.entryCount > 0
        ? `${summary.entryCount} ${summary.entryCount === 1 ? "package part" : "package parts"}`
        : "Native preview ready";

  const handleSheetKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = summary.sheetNames.length;
    if (count < 2) return;
    let next: number | null = null;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;
    else if (event.key === "ArrowLeft") next = (index - 1 + count) % count;
    else if (event.key === "ArrowRight") next = (index + 1) % count;
    if (next === null) return;
    event.preventDefault();
    setActiveSheetIndex(next);
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLElement>('[role="tab"]')
      .item(next)
      ?.focus();
  };

  return (
    <div
      ref={rootRef}
      className="h-full min-h-0 w-full min-w-0 overflow-auto bg-background p-4"
      data-office-preview-kind={kind}
      data-testid={`macos-office-preview-${kind}`}
    >
      <section className="mx-auto flex w-full max-w-2xl flex-col gap-4 rounded-xl border border-card-border bg-card p-5 text-foreground">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
              <Icon className="size-5" aria-hidden />
            </div>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="truncate text-ui-base font-medium text-foreground">{fileName}</h3>
                <Badge variant="secondary">
                  {canQuickLook ? badgeLabel : `${badgeLabel} summary`}
                </Badge>
              </div>
              {hasPath ? (
                <p className="truncate font-mono text-ui-sm text-foreground-subtlest" title={sourcePath}>
                  {shortDisplayPath}
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="default"
              variant={canQuickLook ? "default" : "outline"}
              data-testid="office-open-quick-look"
              disabled={!canQuickLook}
              title={
                canQuickLook
                  ? "Preview this document with macOS Quick Look"
                  : "Quick Look is available in the macOS desktop app"
              }
              onClick={() => void triggerMacosQuickLook(platform, sourcePath)}
            >
              <EyeIcon aria-hidden="true" />
              Open in macOS Quick Look
            </Button>
            {canOpenDefault ? (
              <Button
                type="button"
                size="default"
                variant="outline"
                data-testid="office-open-default-app"
                onClick={() => void triggerMacosOpenDefaultApp(platform, sourcePath)}
              >
                <ExternalLinkIcon aria-hidden="true" />
                Open in default app
              </Button>
            ) : null}
          </div>
        </div>

        {!canQuickLook ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="office-quick-look-desktop-note">
            Showing the local OOXML summary. Open this workspace in the Orvlet macOS desktop app to preview full pagination in Quick Look.
          </p>
        ) : null}

        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border pt-3.5 text-ui-sm sm:grid-cols-3">
          <div>
            <dt className="text-foreground-subtle">Format</dt>
            <dd className="font-medium text-foreground">
              {summary.containerFormat === "ooxml-zip"
                ? "OOXML Archive"
                : summary.containerFormat === "ole2-compound"
                  ? "Legacy OLE2 Binary"
                  : `${badgeLabel} Binary`}
            </dd>
          </div>
          <div>
            <dt className="text-foreground-subtle">Size</dt>
            <dd className="font-mono text-foreground tabular-nums">{byteSizeLabel}</dd>
          </div>
          <div>
            <dt className="text-foreground-subtle">Structure</dt>
            <dd className="text-foreground">{structureText}</dd>
          </div>
          {summary.title ? (
            <div className="col-span-full">
              <dt className="text-foreground-subtle">Title</dt>
              <dd className="truncate text-foreground">{summary.title}</dd>
            </div>
          ) : null}
        </dl>

        {kind === "excel" && summary.sheetNames.length > 0 ? (
          <div
            aria-label={sheetTabsLabel}
            className="flex flex-wrap gap-1 border-t border-border pt-3"
            role="tablist"
          >
            {summary.sheetNames.map((name, index) => {
              const active = index === activeSheetIndex;
              return (
                <button
                  key={`${name}:${index}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  onClick={() => setActiveSheetIndex(index)}
                  onKeyDown={(event) => handleSheetKeyDown(event, index)}
                  className={cn(
                    "h-7 max-w-48 truncate rounded-lg border px-2.5 text-ui-sm transition-colors",
                    active
                      ? "border-border-hover bg-selected font-medium text-foreground"
                      : "border-transparent text-foreground-subtle hover:bg-hover hover:text-foreground",
                  )}
                >
                  {name}
                </button>
              );
            })}
          </div>
        ) : null}

        {quickLookThumbnail ? (
          <div
            className="flex flex-col gap-2 border-t border-border pt-3.5"
            data-testid="office-quick-look-thumbnail"
          >
            <div className="flex w-full justify-center overflow-hidden rounded-lg border border-border bg-surface p-2">
              <img
                src={quickLookThumbnail.dataUrl}
                alt={`${fileName} Quick Look preview`}
                width={quickLookThumbnail.width}
                height={quickLookThumbnail.height}
                className="max-h-72 max-w-full rounded-md object-contain"
                onError={() => setQuickLookThumbnail(null)}
              />
            </div>
          </div>
        ) : null}

        {summary.previewLines.length > 0 ? (
          <div
            className="space-y-1.5 border-t border-border pt-3.5 text-ui-base leading-6 text-foreground"
            data-testid="office-xml-metadata-preview"
          >
            <p className="text-ui-sm font-medium text-foreground-subtle">Document excerpt</p>
            {summary.previewLines.map((line, index) => (
              <p key={index} className="whitespace-pre-wrap break-words">
                {line}
              </p>
            ))}
          </div>
        ) : (
          <p className="border-t border-border pt-3.5 text-ui-sm text-foreground-subtle" data-testid="office-quick-look-fallback">
            Open in macOS Quick Look or the default application to inspect full pagination, formulas, and layout.
          </p>
        )}
      </section>
    </div>
  );
}

export function PreviewPaneOfficeLegacyDocContent({
  buffer,
  errorMessage,
  onOpenBrowserUrl,
  sourcePath,
}: {
  buffer: ArrayBuffer;
  errorMessage: string;
  onOpenBrowserUrl?: (url: string) => void;
  sourcePath: string;
}) {
  return (
    <MacosOfficeQuickLookSurface
      buffer={buffer}
      errorMessage={errorMessage}
      kind="doc"
      onOpenBrowserUrl={onOpenBrowserUrl}
      sourcePath={sourcePath}
    />
  );
}
