/**
 * Scan document images to a searchable PDF (specs/document-scan-pdf.md): limits and the runtime-validated
 * shapes of every request and result between the renderer and Main. No file path crosses this boundary;
 * pages are named by opaque ids Main hands out after the user chose the files. Pure.
 */
import { z } from "zod";

export const DOCUMENT_SCAN_MAX_PAGES = 30;
export const DOCUMENT_SCAN_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const DOCUMENT_SCAN_IMAGE_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "heic",
  "heif",
  "tif",
  "tiff",
  "bmp",
  "gif",
  "webp",
] as const;
/** Each crop inset is at most this fraction of its side, so at least 10 % of a side is kept. */
export const DOCUMENT_SCAN_MAX_CROP_INSET = 0.45;
export const DOCUMENT_SCAN_ROTATIONS = [0, 90, 180, 270] as const;
export type DocumentScanRotation = (typeof DOCUMENT_SCAN_ROTATIONS)[number];

const id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u);
const message = z.string().min(1).max(2_000);
const inset = z.number().finite().min(0).max(DOCUMENT_SCAN_MAX_CROP_INSET);

export const documentScanCropSchema = z
  .object({ top: inset, right: inset, bottom: inset, left: inset })
  .strict();
export type DocumentScanCrop = z.infer<typeof documentScanCropSchema>;
export const DOCUMENT_SCAN_NO_CROP: DocumentScanCrop = { top: 0, right: 0, bottom: 0, left: 0 };

export const documentScanChosenPageSchema = z
  .object({
    pageId: id,
    /** The file's name only, for the page list. */
    name: z.string().min(1).max(512),
    /** A small JPEG of the decoded image, as a data URL. */
    thumbnail: z.string().startsWith("data:image/").max(2_000_000),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .strict();
export type DocumentScanChosenPage = z.infer<typeof documentScanChosenPageSchema>;

export const documentScanChooseResultSchema = z.union([
  z.object({ ok: z.literal(true), pages: z.array(documentScanChosenPageSchema).max(DOCUMENT_SCAN_MAX_PAGES), refused: z.array(message).max(DOCUMENT_SCAN_MAX_PAGES * 4) }).strict(),
  z.object({ ok: z.literal(false), cancelled: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), message }).strict(),
]);
export type DocumentScanChooseResult = z.infer<typeof documentScanChooseResultSchema>;

/** `keepPageIds`: the pages still in the dialog; Main forgets this window's other chosen pages first. */
export const documentScanChooseRequestSchema = z
  .object({ keepPageIds: z.array(id).max(DOCUMENT_SCAN_MAX_PAGES) })
  .strict();
export type DocumentScanChooseRequest = z.infer<typeof documentScanChooseRequestSchema>;

const cameraKind = z.enum(["continuity", "desk_view", "built_in"]);
const cameraId = z.string().trim().min(1).max(512);
const cameraName = z.string().min(1).max(508);
const cameraFailure = z.object({ ok: z.literal(false), message, code: z.string().max(64).optional() }).strict();

export const documentScanCameraListResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    authorizationStatus: z.enum(["authorized", "denied", "restricted", "not_determined", "unknown"]),
    cameras: z.array(z.object({
      id: cameraId,
      name: cameraName,
      kind: cameraKind,
      deviceType: z.string().max(128),
      isConnected: z.boolean(),
      isSuspended: z.boolean(),
    }).strict()).max(64),
  }).strict(),
  cameraFailure,
]);
export type DocumentScanCameraListResult = z.infer<typeof documentScanCameraListResultSchema>;

export const documentScanCameraCaptureRequestSchema = documentScanChooseRequestSchema.extend({
  deviceId: cameraId,
});
export type DocumentScanCameraCaptureRequest = z.infer<typeof documentScanCameraCaptureRequestSchema>;

export const documentScanCameraCaptureResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    page: documentScanChosenPageSchema,
    deviceId: cameraId,
    deviceName: cameraName,
    kind: cameraKind,
    lensSmudge: z.object({ detected: z.boolean(), confidence: z.number().min(0).max(1) }).strict().nullable(),
  }).strict(),
  cameraFailure,
]);
export type DocumentScanCameraCaptureResult = z.infer<typeof documentScanCameraCaptureResultSchema>;

export const DOCUMENT_SCAN_MAX_STRUCTURED_TEXT = 20_000;
export const DOCUMENT_SCAN_MAX_BARCODES = 32;
export const DOCUMENT_SCAN_MAX_BARCODE_PAYLOAD = 2_048;
export const documentScanBarcodeSchema = z.object({
  payload: z.string().max(DOCUMENT_SCAN_MAX_BARCODE_PAYLOAD),
  symbology: z.string().min(1).max(128),
  confidence: z.number().min(0).max(1),
}).strict();
export type DocumentScanBarcode = z.infer<typeof documentScanBarcodeSchema>;

export const documentScanRunPageSchema = z
  .object({
    pageId: id,
    rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
    crop: documentScanCropSchema,
  })
  .strict();
export type DocumentScanRunPage = z.infer<typeof documentScanRunPageSchema>;

export const documentScanRunRequestSchema = z
  .object({ jobId: id, autoDeskew: z.boolean().optional(), pages: z.array(documentScanRunPageSchema).min(1).max(DOCUMENT_SCAN_MAX_PAGES) })
  .strict();
export type DocumentScanRunRequest = z.infer<typeof documentScanRunRequestSchema>;

export const documentScanResultPageSchema = z
  .object({
    page: z.number().int().positive(),
    pageId: id,
    /** The page as it is in the PDF (rotated and cropped), as a JPEG data URL. */
    preview: z.string().startsWith("data:image/jpeg;base64,").max(4_000_000),
    /** The text read back from the PDF's text layer with PDFKit. */
    text: z.string().max(200_000),
    structuredText: z.string().max(DOCUMENT_SCAN_MAX_STRUCTURED_TEXT).optional(),
    barcodes: z.array(documentScanBarcodeSchema).max(DOCUMENT_SCAN_MAX_BARCODES).optional(),
    width: z.number().positive(),
    height: z.number().positive(),
  })
  .strict();
export type DocumentScanResultPage = z.infer<typeof documentScanResultPageSchema>;

export const documentScanRunResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      jobId: id,
      resultId: id,
      pdfBytes: z.number().int().positive(),
      pages: z.array(documentScanResultPageSchema).min(1).max(DOCUMENT_SCAN_MAX_PAGES),
    })
    .strict(),
  z.object({ ok: z.literal(false), jobId: id, cancelled: z.literal(true), message }).strict(),
  z.object({ ok: z.literal(false), jobId: id, message, page: z.number().int().positive().optional() }).strict(),
]);
export type DocumentScanRunResult = z.infer<typeof documentScanRunResultSchema>;

export const documentScanProgressSchema = z
  .object({
    jobId: id,
    /** Pages finished so far. */
    done: z.number().int().min(0),
    pageCount: z.number().int().positive(),
  })
  .strict();
export type DocumentScanProgress = z.infer<typeof documentScanProgressSchema>;

export const documentScanSaveResultSchema = z.union([
  z.object({ ok: z.literal(true), fileName: z.string().min(1).max(512) }).strict(),
  z.object({ ok: z.literal(false), cancelled: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), message }).strict(),
]);
export type DocumentScanSaveResult = z.infer<typeof documentScanSaveResultSchema>;

export const documentScanIdSchema = id;

/** Removes a result's job folder; `releaseSelection` also forgets the window's chosen pages (dialog closed). */
export const documentScanDiscardRequestSchema = z
  .object({ resultId: id.optional(), releaseSelection: z.boolean().optional() })
  .strict();
export type DocumentScanDiscardRequest = z.infer<typeof documentScanDiscardRequestSchema>;

/** A fresh opaque id for a job (renderer) or a page/result (Main). */
export function createDocumentScanId(random: () => string = () => crypto.randomUUID()): string {
  return random().replaceAll(/[^A-Za-z0-9_-]/gu, "").slice(0, 64);
}

/** The next clockwise (`direction` 1) or counterclockwise (-1) quarter turn. */
export function turnDocumentScanPage(rotation: DocumentScanRotation, direction: 1 | -1): DocumentScanRotation {
  return ((((rotation + direction * 90) % 360) + 360) % 360) as DocumentScanRotation;
}

/** Clamps a crop inset given in percent to the allowed fraction. */
export function documentScanInsetFromPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.round(Math.min(DOCUMENT_SCAN_MAX_CROP_INSET * 100, Math.max(0, percent))) / 100;
}

/** Pages whose read-back text contains `query` (case- and accent-insensitive), in PDF order. */
export function searchDocumentScanPages(pages: readonly Pick<DocumentScanResultPage, "page" | "text">[], query: string): number[] {
  const fold = (value: string) => value.normalize("NFD").replaceAll(/\p{M}/gu, "").toLocaleLowerCase("en-US");
  const needle = fold(query.trim());
  if (!needle) return [];
  return pages.filter((page) => fold(page.text).includes(needle)).map((page) => page.page);
}
