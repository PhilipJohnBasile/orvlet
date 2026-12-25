// "Scan documents to PDF…" (specs/document-scan-pdf.md): choose document images, order, rotate and
// crop them, then preview and search the assembled PDF before saving it.
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DOCUMENT_SCAN_MAX_CROP_INSET,
  DOCUMENT_SCAN_MAX_PAGES,
  searchDocumentScanPages,
  type DocumentScanCrop,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useDocumentScan, type DocumentScanEditablePage } from "./useDocumentScan.js";

const CAMERA_KIND_LABELS = { continuity: "Continuity Camera", desk_view: "Desk View", built_in: "Built-in camera" };

const CROP_SIDES: ReadonlyArray<{ side: keyof DocumentScanCrop; label: string }> = [
  { side: "top", label: "Top" },
  { side: "right", label: "Right" },
  { side: "bottom", label: "Bottom" },
  { side: "left", label: "Left" },
];

/** The page as it will be scanned: the thumbnail turned clockwise, then cropped by the insets. */
function PageThumbnail({ page }: { page: DocumentScanEditablePage }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext?.("2d");
    if (!canvas || !context) return;
    const image = new Image();
    let live = true;
    image.onload = () => {
      if (!live) return;
      const quarter = page.rotation % 180 !== 0;
      const turnedWidth = quarter ? image.height : image.width;
      const turnedHeight = quarter ? image.width : image.height;
      const { top, right, bottom, left } = page.crop;
      const keptWidth = Math.max(1, Math.round(turnedWidth * (1 - left - right)));
      const keptHeight = Math.max(1, Math.round(turnedHeight * (1 - top - bottom)));
      canvas.width = keptWidth;
      canvas.height = keptHeight;
      context.save();
      context.translate(-turnedWidth * left, -turnedHeight * top);
      context.translate(turnedWidth / 2, turnedHeight / 2);
      context.rotate((page.rotation * Math.PI) / 180);
      context.drawImage(image, -image.width / 2, -image.height / 2);
      context.restore();
      setDrawn(true);
    };
    image.src = page.thumbnail;
    return () => {
      live = false;
    };
  }, [page.thumbnail, page.rotation, page.crop]);
  return (
    <div className="flex h-36 w-28 shrink-0 items-center justify-center rounded border border-border bg-muted">
      <canvas
        ref={canvasRef}
        className={drawn ? "max-h-36 max-w-28" : "hidden"}
        data-rotation={page.rotation}
        aria-label={`${page.name}, turned ${page.rotation}°`}
      />
      {drawn ? null : <img src={page.thumbnail} alt="" className="max-h-36 max-w-28" />}
    </div>
  );
}

export interface DocumentScanDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
}

export function DocumentScanDialog({ open, onOpenChange }: DocumentScanDialogProps) {
  const platform = useOptionalPlatform();
  const scan = useDocumentScan(platform);
  const [query, setQuery] = useState("");
  const [cropOpen, setCropOpen] = useState<string | null>(null);
  const matches = useMemo(() => (scan.result ? searchDocumentScanPages(scan.result.pages, query) : []), [scan.result, query]);
  const { reset } = scan;

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      reset();
      setQuery("");
      setCropOpen(null);
    }
    onOpenChange(next);
  };

  const running = scan.phase === "running";
  const busy = running || scan.choosing;
  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[88vh] max-w-4xl overflow-auto" data-testid="document-scan-dialog">
        <DialogHeader>
          <DialogTitle>Scan documents to PDF</DialogTitle>
          <DialogDescription>
            Choose up to {DOCUMENT_SCAN_MAX_PAGES} document images, put them in order, rotate and crop them. Text is recognized on
            this Mac and added to the PDF so it can be searched. You can also capture a page with a camera.
          </DialogDescription>
        </DialogHeader>

        {scan.error ? (
          <p role="alert" className="text-ui-base text-destructive" data-testid="document-scan-error">
            {scan.error}
          </p>
        ) : null}
        {scan.notices.length > 0 ? (
          <ul className="text-ui-sm text-foreground-subtle" data-testid="document-scan-refused">
            {scan.notices.map((notice) => (
              <li key={notice}>{notice}</li>
            ))}
          </ul>
        ) : null}

        {scan.phase !== "result" ? (
          <section className="grid gap-3" aria-label="Pages">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => void scan.choose()}
                disabled={busy || scan.pages.length >= DOCUMENT_SCAN_MAX_PAGES}
                data-testid="document-scan-choose"
              >
                {scan.pages.length === 0 ? "Choose images…" : "Add images…"}
              </Button>
              {scan.cameraAvailable ? (
                <Button
                  type="button"
                  variant="outline"
                  className="h-7"
                  disabled={busy || scan.pages.length >= DOCUMENT_SCAN_MAX_PAGES}
                  onClick={() => void scan.findCameras()}
                >
                  {scan.cameraList ? "Refresh cameras" : "Find cameras"}
                </Button>
              ) : null}
              <span className="text-ui-sm text-foreground-subtle" data-testid="document-scan-count">
                {scan.pages.length === 1 ? "1 page" : `${scan.pages.length} pages`}
              </span>
            </div>
            {scan.cameraList ? (
              scan.cameraList.authorizationStatus !== "authorized" ? (
                <p className="text-ui-sm text-foreground-subtle" role="status">
                  Camera access is required. Check Camera under Privacy &amp; Security in System Settings, or choose image files.
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Select value={scan.cameraId} onValueChange={scan.setCameraId} disabled={busy || !scan.cameraList.cameras.length}>
                    <SelectTrigger aria-label="Document camera" className="h-7 w-auto">
                      <SelectValue placeholder="Choose a camera" />
                    </SelectTrigger>
                    <SelectContent>
                      {scan.cameraList.cameras.map((camera) => (
                        <SelectItem key={camera.id} value={camera.id} disabled={!camera.isConnected || camera.isSuspended}>
                          {camera.name} ({CAMERA_KIND_LABELS[camera.kind]})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-7"
                    disabled={busy || !scan.cameraId || scan.pages.length >= DOCUMENT_SCAN_MAX_PAGES}
                    onClick={() => void scan.capture()}
                  >
                    Capture page
                  </Button>
                  {!scan.cameraId ? <p role="status" className="text-ui-sm text-foreground-subtle">No camera is available.</p> : null}
                </div>
              )
            ) : null}
            <label className="flex w-fit items-center gap-2 text-ui-sm">
              <Checkbox disabled={busy} checked={scan.autoDeskew} onCheckedChange={(checked) => scan.setAutoDeskew(checked === true)} />
              Auto-deskew pages
            </label>
            {scan.pages.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">No images chosen yet.</p>
            ) : (
              <ol className="grid gap-2" data-testid="document-scan-pages">
                {scan.pages.map((page, index) => (
                  <li
                    key={page.pageId}
                    className="flex gap-3 rounded-md border border-border p-2"
                    data-testid="document-scan-page"
                    data-page-name={page.name}
                  >
                    <PageThumbnail page={page} />
                    <div className="grid min-w-0 flex-1 content-start gap-2">
                      <p className="truncate font-medium">
                        {index + 1}. {page.name}
                      </p>
                      <p className="text-ui-sm text-foreground-subtle">
                        Turned {page.rotation}° · crop {Math.round(page.crop.top * 100)}/{Math.round(page.crop.right * 100)}/
                        {Math.round(page.crop.bottom * 100)}/{Math.round(page.crop.left * 100)} %
                      </p>
                      <div className="flex flex-wrap gap-1">
                        <Button type="button" size="sm" variant="ghost" disabled={busy || index === 0} onClick={() => scan.move(index, -1)} aria-label={`Move ${page.name} up`}>
                          Move up
                        </Button>
                        <Button type="button" size="sm" variant="ghost" disabled={busy || index === scan.pages.length - 1} onClick={() => scan.move(index, 1)} aria-label={`Move ${page.name} down`}>
                          Move down
                        </Button>
                        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => scan.rotate(index, -1)} aria-label={`Rotate ${page.name} left`}>
                          Rotate left
                        </Button>
                        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => scan.rotate(index, 1)} aria-label={`Rotate ${page.name} right`}>
                          Rotate right
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          aria-expanded={cropOpen === page.pageId}
                          onClick={() => setCropOpen((current) => (current === page.pageId ? null : page.pageId))}
                          aria-label={`Crop ${page.name}`}
                        >
                          Crop
                        </Button>
                        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => scan.remove(index)} aria-label={`Remove ${page.name}`}>
                          Remove
                        </Button>
                      </div>
                      {cropOpen === page.pageId ? (
                        <fieldset className="flex flex-wrap gap-2" aria-label={`Crop insets of ${page.name}`}>
                          {CROP_SIDES.map(({ side, label }) => (
                            <label key={side} className="flex items-center gap-1 text-ui-sm">
                              {label} %
                              <Input
                                type="number"
                                min={0}
                                max={DOCUMENT_SCAN_MAX_CROP_INSET * 100}
                                step={1}
                                className="w-20"
                                value={Math.round(page.crop[side] * 100)}
                                disabled={busy}
                                onChange={(event) => scan.setCrop(index, side, Number(event.target.value))}
                                aria-label={`${label} crop of ${page.name} in percent`}
                              />
                            </label>
                          ))}
                        </fieldset>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ol>
            )}
            {running && scan.progress ? (
              <p role="status" className="text-ui-base" data-testid="document-scan-progress">
                Recognizing text: {scan.progress.done} of {scan.progress.pageCount} pages done…
              </p>
            ) : null}
          </section>
        ) : scan.result ? (
          <section className="grid gap-3" aria-label="Searchable preview" data-testid="document-scan-preview">
            <p className="text-ui-base">
              {scan.result.pages.length} pages · {Math.max(1, Math.round(scan.result.pdfBytes / 1024))} KB. The text below is read back
              from the PDF itself.
            </p>
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search the PDF text"
              aria-label="Search the PDF text"
              data-testid="document-scan-search"
            />
            {query.trim() ? (
              <p role="status" className="text-ui-sm" data-testid="document-scan-matches">
                {matches.length === 0
                  ? "No page contains this text."
                  : `Found on page${matches.length === 1 ? "" : "s"} ${matches.join(", ")}.`}
              </p>
            ) : null}
            <ol className="grid gap-3">
              {scan.result.pages.map((page) => {
                const matched = matches.includes(page.page);
                return (
                  <li
                    key={page.page}
                    className={`flex gap-3 rounded-md border p-2 ${matched ? "border-primary" : "border-border"}`}
                    data-testid="document-scan-preview-page"
                    data-page={page.page}
                    data-match={matched ? "true" : "false"}
                  >
                    <img src={page.preview} alt={`PDF page ${page.page}`} className="max-h-60 w-40 shrink-0 rounded border border-border object-contain" />
                    <div className="grid min-w-0 content-start gap-1">
                      <p className="font-medium">Page {page.page}</p>
                      <pre className="whitespace-pre-wrap font-sans text-ui-sm" data-testid="document-scan-preview-text">
                        {page.text || "No text found"}
                      </pre>
                      {page.structuredText || page.barcodes?.length ? (
                        <details className="text-ui-sm text-foreground-subtle">
                          <summary className="cursor-pointer">Page analysis</summary>
                          {page.structuredText ? (
                            <section aria-label="Structured text" className="mt-2 grid gap-1">
                              <p className="font-medium">Structured text</p>
                              <pre className="whitespace-pre-wrap break-words font-sans">{page.structuredText}</pre>
                            </section>
                          ) : null}
                          {page.barcodes?.length ? (
                            <section aria-label="Barcodes" className="mt-2 grid gap-1">
                              <p className="font-medium">Barcodes</p>
                              <ul className="list-disc space-y-1 break-words pl-4">
                                {page.barcodes.map((barcode, index) => (
                                  <li key={index}>{barcode.symbology} · {barcode.payload}</li>
                                ))}
                              </ul>
                            </section>
                          ) : null}
                        </details>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
            {scan.savedName ? (
              <p role="status" className="text-ui-base" data-testid="document-scan-saved">
                Saved as {scan.savedName}.
              </p>
            ) : null}
          </section>
        ) : null}

        <DialogFooter>
          {scan.phase === "result" ? (
            <>
              <Button type="button" variant="outline" onClick={scan.backToEdit} data-testid="document-scan-back">
                Back to pages
              </Button>
              <Button
                type="button"
                onClick={() => void scan.save()}
                disabled={scan.saving || Boolean(scan.savedName)}
                data-testid="document-scan-save"
              >
                Save PDF…
              </Button>
            </>
          ) : running ? (
            <Button type="button" variant="outline" onClick={scan.cancel} data-testid="document-scan-cancel">
              Cancel
            </Button>
          ) : (
            <Button
              type="button"
              onClick={() => void scan.create()}
              disabled={busy || scan.pages.length === 0}
              data-testid="document-scan-create"
            >
              Create searchable PDF
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
