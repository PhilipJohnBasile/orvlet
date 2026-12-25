# Scan document images to a searchable PDF

## Goal

The user explicitly chooses a few document images (photos or scans of pages), puts them in order,
rotates and crops each page, and Orvlet recognizes the text on this Mac and assembles one PDF whose
pages are the images with an invisible text layer, so the PDF is searchable and its text can be
copied. Before saving, a preview shows every page of the assembled PDF in its final order with the
text read back from the PDF itself, and a search box finds the pages that contain a word.

Nothing is read before the user chooses files or explicitly captures a page: opening the dialog does not open a file panel, list a folder, touch the camera or read the clipboard. Images come from the native open panel or an explicit user-triggered single-shot Continuity Camera / Desk View / built-in camera capture (`AVCaptureDevice.DiscoverySession` + `AVCapturePhotoOutput`, failing closed without unsolicited permission prompts if camera permission is not granted).

## Ownership and data flow

```text
command palette "Scan documents to PDF…" → DocumentScanDialog (renderer, no paths)
  Choose images… / Add images… → IPlatformService.chooseDocumentScanImages()
    Main: native open panel (images, multiple) → selection kept in Main, keyed by opaque page ids
          → small thumbnails (data URLs) back to the renderer; no path crosses to the renderer
  List / Capture camera (explicit user action) → documentScan.listCameras / captureCameraPage
    helper: `orvlet-pdf-text --list-cameras` / `--capture-camera` (Continuity Camera / Desk View / built-in + optional DetectLensSmudgeRequest hint)
  reorder (Move up/down), Rotate left/right (90° steps), Crop (insets of the rotated page), optional autoDeskew
  Create searchable PDF → IPlatformService.runDocumentScan({ jobId, pages: [{ pageId, rotation, crop }], autoDeskew? })
    Main: private temp job folder → manifest → `orvlet-pdf-text --scan-pdf` (bundled helper)
          helper: per page decode → rotate → crop → optional auto-deskew (DetectDocumentSegmentationRequest + CIPerspectiveCorrection)
                  → Vision text & structured document recognition + DetectBarcodesRequest → PDF page
                  (image + invisible text placed at each recognized line) → page preview image
                  then reopens the written PDF with PDFKit and reports each page's text layer + barcodes/structuredText
          progress events per page → renderer (onDocumentScanProgress, sender window only)
  Cancel → IPlatformService.cancelDocumentScan(jobId): helper terminated, job folder removed
  preview: page images + text read back from the PDF, search over that text
  Save PDF… → IPlatformService.saveDocumentScan(resultId): native save panel → copy → job folder removed
  Close / Back to edit → IPlatformService.discardDocumentScan(resultId): job folder removed
```

- **Main** (`packages/desktop/src/main/documentScan.ts`, IPC in `documentScanMain.ts`, the process
  runner in `documentScanHelperProcess.ts`) owns the
  selection, the job, the temp folder and the helper process. A selection and a result belong to the
  window (`webContents`) that created them; another window's request is refused.
- **Helper**: `packages/desktop/native/pdf-text/ScanToPdf.swift` (dispatched from `main.swift`), `--scan-pdf <manifest.json> --output
  <file.pdf> --previews <dir>`. It needs no privacy permission and makes no network request.
- **Shared contract**: `packages/shared/src/document-scan.ts` (limits, zod schemas of every IPC
  request and result, crop/rotation normalization).
- **UI**: `packages/ui/src/document-scan/`. Page order, rotation and crop live in the dialog until a
  run; the assembled PDF lives only in Main's temp folder until it is saved or discarded.

Camera discovery begins only on **Find cameras**. **Capture page** takes one photo with the
selected connected camera and requires existing macOS permission. Main validates the capture
request and keeps the resulting JPEG in a private window-owned folder. A close or window loss
cancels an in-flight capture and drops its file. Repeated capture requests while one is active
are refused. The renderer receives only the page ID, thumbnail and bounded camera metadata.

**Auto-deskew pages** applies to the entire run and defaults to off. Vision structured text
and barcode values appear in the originating window’s successful per-page result. Structured
text is capped at 20,000 characters, with at most 32 barcodes of up to 2,048 characters each
per page. These are plain-text observations. PDF search still uses the PDFKit read-back text.

## Limits

- 1–30 pages per PDF; each chosen file is a regular file of at most 50 MiB with an image extension
  (`png`, `jpg`, `jpeg`, `heic`, `heif`, `tif`, `tiff`, `bmp`, `gif`, `webp`). Choosing more replaces
  nothing: **Add images…** appends until 30; extra files are refused with a message.
- Rotation is 0, 90, 180 or 270 degrees clockwise. Crop is four insets (top, right, bottom, left) of
  0–45 % of the rotated page each; the kept area is never smaller than 10 % of either side.
- A page is decoded at most 4,000 pixels on its longest side. A PDF page is 612 points wide and as
  tall as the cropped image's aspect ratio requires. Preview images are JPEGs at most 1,000 pixels
  on their longest side.
- The helper has 60 seconds per page plus 30 seconds (at most 10 minutes); past that the job fails
  with "Scanning took too long." and the job folder is removed.

## Processing order and text layer

Each page is processed in the order given: decode (orientation metadata applied, flattened onto
white) → rotate clockwise → crop by the insets of the rotated page → recognize text (Vision,
accurate, with language correction) → draw the image over the whole PDF page → draw each
recognized line in invisible text mode at its bounding box, horizontally scaled to the box width.
After all pages are written, the helper opens the PDF with PDFKit and reports each page's text
layer; the preview and search use that read-back text, not the recognizer output, so the preview
shows what the saved PDF really contains.

## Failure, cancellation and cleanup

- **Text recognition fails** on a page (Vision throws): the job fails as a whole with "Text
  recognition failed on page N." No PDF is offered, and the job folder is removed. The page order,
  rotation and crop stay in the dialog, so **Create searchable PDF** can be retried. A page whose
  recognition succeeds with no text is not a failure: it becomes an image-only page and the preview
  says "No text found".
- **A chosen image is no longer readable** (moved, replaced, not an image): the job fails with
  "Page N could not be read as an image."; same cleanup.
- **Cancel** during a run terminates the helper (SIGTERM, then SIGKILL after 2 s), removes the job
  folder and reports "Scanning was cancelled." No partial PDF is offered. A late progress or result
  event of a cancelled or superseded job is ignored by the dialog (its job id no longer matches).
- **Bounded cleanup**: every job folder is `<userData>/document-scan/job-*` (the profile's own folder, so
  another Orvlet profile's jobs are never touched) with mode 0700. It is
  removed on failure, cancel, save, discard, when the selection's window closes, and at quit. At
  startup Main removes any job folder left by a crash. At most one job runs per window: the job is
  reserved synchronously before the run's first await, so a second run from that window started while
  one is running is refused with "A scan is already running." A run started right after a cancel
  waits for the cancelled job to finish (its helper exits on SIGTERM, or SIGKILL after 2 s) and then
  starts. A new run first discards that window's previous result. A run whose job was cancelled, or
  whose window or selection was released, at any point (including while the finished PDF's previews
  are read back) keeps no result and removes its job folder at once, not at the next launch. The
  dialog ignores a second **Create searchable PDF** activation while its run is in flight. Nothing is written outside the job folder except the
  file the user picks in the save panel.
- Logs carry page counts, sizes and durations only, never paths or recognized text.

## Diagnostics for acceptance

The helper accepts `--fail-ocr-page N` (recognition throws on page N) and `--page-delay-ms N`
(a pause before each page) so a real failure and a cancellation can be exercised in the real
helper. Main never passes them; an acceptance run substitutes a wrapper with
`ORVLET_DOCUMENT_SCAN_HELPER_PATH`, which Main honors only when it names an executable file.

## Verification

- `tests/document-scan.test.ts`: pure parts (rotation, crop clamp, schemas, search); Main's module
  with fake panels and thumbnails but the real built helper, real process runner and real files —
  three synthetic pages drawn by `tests/fixtures/document-scan/make-pages.swift`, chosen out of order,
  reordered, rotated and cropped; read-back text and order, the saved PDF's text layer through the
  existing PDF mode, window ownership, an injected recognition failure, cancel after the first
  page, a window closing mid-run, an image made unreadable after the choice, and job-folder cleanup
  after each; a source guard that the scan UI has no implicit camera, clipboard or drop intake; with the real
  helper, two simultaneous runs from one window start one helper, a retry right after cancel waits and
  succeeds, and no job folder outlives its window.
- `tests/document-scan-races.test.ts`: Main's module with in-memory ports held open by the test, for
  exact interleavings: two runs started together (the second refused, one helper, no folder left after
  the window closes); the window closing while the helper lookup is pending (no helper starts); the
  window or the selection being released while a finished run reads back its previews (no result,
  folder removed at once); a retry right after cancel waiting for the stopped helper (never two helpers).
- `packages/ui/test/documentScanDialog.test.tsx`: no platform call before the user chooses; reorder,
  rotate and crop in the run request; progress of the current job only; cancel with a late result
  that is discarded; failure keeps the pages; the searchable preview, save and close; a fast double
  activation of **Create searchable PDF** sends one run request.
- Real Electron acceptance in an isolated profile:
  `tests/fixtures/document-scan-real-app.row1476.mjs`.
