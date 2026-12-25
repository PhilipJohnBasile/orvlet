// Scan document images to a searchable PDF (specs/document-scan-pdf.md). Main owns the chosen paths,
// the job folder and the helper process; the renderer only sees opaque page ids, thumbnails, progress,
// page previews and the text read back from the assembled PDF. Every side effect goes through ports.
import { basename, extname, join } from "node:path";
import { z } from "zod";
import {
  DOCUMENT_SCAN_IMAGE_EXTENSIONS,
  DOCUMENT_SCAN_MAX_FILE_BYTES,
  DOCUMENT_SCAN_MAX_PAGES,
  DOCUMENT_SCAN_MAX_BARCODES,
  DOCUMENT_SCAN_MAX_BARCODE_PAYLOAD,
  DOCUMENT_SCAN_MAX_STRUCTURED_TEXT,
  documentScanBarcodeSchema,
  documentScanCameraCaptureResultSchema,
  documentScanCameraListResultSchema,
  type DocumentScanBarcode,
  type DocumentScanCameraCaptureResult,
  type DocumentScanCameraListResult,
  createDocumentScanId,
  documentScanChooseRequestSchema,
  documentScanDiscardRequestSchema,
  documentScanIdSchema,
  documentScanRunRequestSchema,
  type DocumentScanChooseResult,
  type DocumentScanChosenPage,
  type DocumentScanProgress,
  type DocumentScanResultPage,
  type DocumentScanRunResult,
  type DocumentScanSaveResult,
} from "@orvlet/shared";

export const DOCUMENT_SCAN_PAGE_TIMEOUT_MS = 60_000;
export const DOCUMENT_SCAN_BASE_TIMEOUT_MS = 30_000;
export const DOCUMENT_SCAN_MAX_TIMEOUT_MS = 10 * 60_000;
export const DOCUMENT_SCAN_CANCELLED_MESSAGE = "Scanning was cancelled.";
export const DOCUMENT_SCAN_TIMEOUT_MESSAGE = "Scanning took too long.";
export const DOCUMENT_SCAN_UNAVAILABLE_MESSAGE = "Document scanning is not available on this Mac.";

export interface DocumentScanPageAnalysis { page: number; structuredText?: string; barcodes: DocumentScanBarcode[]; }
export interface DocumentScanRunOptions { autoDeskew?: boolean; }
export interface DocumentScanHelperRun { lastLine: string | null; stopped: boolean; }

export interface DocumentScanPorts {
  pickImages(): Promise<string[] | null>;
  pickSavePath(defaultName: string): Promise<string | null>;
  stat(path: string): Promise<{ isFile: boolean; size: number }>;
  thumbnail(path: string): Promise<{ dataUrl: string; width: number; height: number } | null>;
  helperPath(): Promise<string | null>;
  createJobFolder(): Promise<string>;
  writeFile(path: string, contents: string): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  fileSize(path: string): Promise<number>;
  copyFile(from: string, to: string): Promise<void>;
  removeFolder(path: string): Promise<void>;
  runHelper(helperPath: string, args: string[], options: { signal: AbortSignal; timeoutMs: number; onLine(line: string): void }): Promise<DocumentScanHelperRun>;
  newId?(): string;
  log?(message: string): void;
}

interface ChosenFile { path: string; name: string; captureFolder?: string; }
interface OwnerState {
  pages: Map<string, ChosenFile>;
  captureFolders: Set<string>;
  capture: AbortController | null;
  choice: symbol | null;
  job: { jobId: string; controller: AbortController; settled: Promise<void> } | null;
  result: { resultId: string; folder: string; pdfPath: string; analysis: DocumentScanPageAnalysis[] } | null;
}

const cameraCaptureHelperSchema = z.union([
  z.object({
    ok: z.literal(true), deviceId: z.string(), deviceName: z.string(),
    kind: z.enum(["continuity", "desk_view", "built_in"]), path: z.string(),
    width: z.number().int().positive(), height: z.number().int().positive(),
    lensSmudge: z.object({ detected: z.boolean(), confidence: z.number() }).nullable().optional(),
  }),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
]);
const barcodeSchema = z.object({ payload: z.string(), symbology: z.string(), confidence: z.number() });
const helperProgressSchema = z.object({ event: z.literal("page"), index: z.number().int().min(0), pageCount: z.number().int().positive() });
const helperResultSchema = z.union([
  z.object({
    ok: z.literal(true), pageCount: z.number().int().positive(),
    pages: z.array(z.object({
      page: z.number().int().positive(), pdfText: z.string(), preview: z.string().regex(/^page-\d+\.jpg$/u),
      width: z.number().positive(), height: z.number().positive(),
      structuredText: z.string().optional(), barcodes: z.array(barcodeSchema).optional(),
    })),
  }),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string().min(1).max(2_000), page: z.number().int().positive().optional() }),
]);

function parseJson(line: string | null): unknown {
  if (!line) return undefined;
  try { return JSON.parse(line); } catch { return undefined; }
}
const isImageName = (path: string) =>
  (DOCUMENT_SCAN_IMAGE_EXTENSIONS as readonly string[]).includes(extname(path).slice(1).toLowerCase());

export function createDocumentScan(ports: DocumentScanPorts) {
  const owners = new Map<number, OwnerState>();
  const newId = () => createDocumentScanId(ports.newId);
  const log = (message: string) => ports.log?.(message);

  const owner = (ownerId: number): OwnerState => {
    let state = owners.get(ownerId);
    if (!state) { state = { pages: new Map(), captureFolders: new Set(), capture: null, choice: null, job: null, result: null }; owners.set(ownerId, state); }
    return state;
  };
  const dropResult = async (state: OwnerState) => {
    const result = state.result;
    state.result = null;
    if (result) await ports.removeFolder(result.folder);
  };
  const dropCaptureFolders = async (state: OwnerState) => {
    const folders = [...state.captureFolders];
    state.captureFolders.clear();
    await Promise.all(folders.map((folder) => ports.removeFolder(folder)));
  };

  const pruneSelection = async (state: OwnerState, keepPageIds: string[]) => {
    const keep = new Set(keepPageIds);
    const folders: string[] = [];
    for (const [pageId, file] of state.pages) {
      if (keep.has(pageId)) continue;
      state.pages.delete(pageId);
      if (file.captureFolder) {
        state.captureFolders.delete(file.captureFolder);
        folders.push(file.captureFolder);
      }
    }
    await Promise.all(folders.map((folder) => ports.removeFolder(folder)));
  };

  const choose = async (ownerId: number, rawRequest: unknown): Promise<DocumentScanChooseResult> => {
    const request = documentScanChooseRequestSchema.safeParse(rawRequest);
    if (!request.success) return { ok: false, message: "The scan request was not valid." };
    const state = owner(ownerId);
    if (state.job || state.capture || state.choice) return { ok: false, message: "Another scan action is in progress." };
    const choice = Symbol();
    state.choice = choice;
    const isCurrent = () => state.choice === choice && owners.get(ownerId) === state;
    try {
      await pruneSelection(state, request.data.keepPageIds);
      // Nothing is read before this explicit choice.
      if (!isCurrent()) return { ok: false, cancelled: true };
      const picked = await ports.pickImages();
      if (!isCurrent() || !picked || picked.length === 0) return { ok: false, cancelled: true };
      const pages: DocumentScanChosenPage[] = [];
      const refused: string[] = [];
      for (const path of picked) {
        const name = basename(path);
        if (state.pages.size >= DOCUMENT_SCAN_MAX_PAGES) { refused.push(`${name}: a scan has at most ${DOCUMENT_SCAN_MAX_PAGES} pages.`); continue; }
        if (!isImageName(path)) { refused.push(`${name}: not a supported image type.`); continue; }
        const info = await ports.stat(path).catch(() => null);
        if (!info?.isFile) { refused.push(`${name}: not a readable file.`); continue; }
        if (info.size > DOCUMENT_SCAN_MAX_FILE_BYTES) { refused.push(`${name}: larger than 50 MiB.`); continue; }
        const thumbnail = await ports.thumbnail(path).catch(() => null);
        if (!thumbnail) { refused.push(`${name}: could not be read as an image.`); continue; }
        if (!isCurrent()) return { ok: false, cancelled: true };
        const pageId = newId();
        state.pages.set(pageId, { path, name });
        pages.push({ pageId, name, thumbnail: thumbnail.dataUrl, width: thumbnail.width, height: thumbnail.height });
      }
      log(`[document-scan] chose ${pages.length} page(s), refused ${refused.length}`);
      return { ok: true, pages, refused };
    } finally {
      if (state.choice === choice) state.choice = null;
    }
  };

  const listCameras = async (): Promise<DocumentScanCameraListResult> => {
    const helper = await ports.helperPath();
    if (!helper) return { ok: false, message: DOCUMENT_SCAN_UNAVAILABLE_MESSAGE };
    try {
      const outcome = await ports.runHelper(helper, ["--list-cameras"], {
        signal: new AbortController().signal, timeoutMs: 5_000, onLine: () => {},
      });
      if (outcome.stopped) return { ok: false, message: "Camera discovery timed out." };
      const parsed = documentScanCameraListResultSchema.safeParse(parseJson(outcome.lastLine));
      if (!parsed.success) return { ok: false, message: "Could not read camera discovery output." };
      return parsed.data.ok
        ? { ok: true, authorizationStatus: parsed.data.authorizationStatus, cameras: parsed.data.cameras }
        : { ok: false, message: parsed.data.message };
    } catch { return { ok: false, message: "Could not list cameras." }; }
  };

  const captureCameraPage = async (ownerId: number, options?: { deviceId?: string; keepPageIds?: string[] }): Promise<DocumentScanCameraCaptureResult> => {
    const state = owner(ownerId);
    if (state.capture || state.job || state.choice) return { ok: false, message: "A scan or capture is already running." };
    const capture = new AbortController();
    state.capture = capture;
    let captureFolder: string | null = null;
    let keepCapture = false;
    const cancelled = { ok: false as const, code: "cancelled", message: "Camera capture was cancelled." };
    try {
      if (options?.keepPageIds) await pruneSelection(state, options.keepPageIds);
      if (state.pages.size >= DOCUMENT_SCAN_MAX_PAGES) return { ok: false, code: "too_many_pages", message: `A scan has at most ${DOCUMENT_SCAN_MAX_PAGES} pages.` };
      const helper = await ports.helperPath();
      if (capture.signal.aborted) return cancelled;
      if (!helper) return { ok: false, code: "unavailable", message: DOCUMENT_SCAN_UNAVAILABLE_MESSAGE };
      captureFolder = await ports.createJobFolder();
      if (capture.signal.aborted) return cancelled;
      const capturePath = join(captureFolder, "capture.jpg");
      const args = ["--capture-camera", "--output", capturePath];
      if (options?.deviceId?.trim()) args.push("--device-id", options.deviceId.trim());
      const outcome = await ports.runHelper(helper, args, { signal: capture.signal, timeoutMs: 15_000, onLine: () => {} });
      if (capture.signal.aborted) return cancelled;
      if (outcome.stopped) return { ok: false, code: "timeout", message: "Camera capture timed out." };
      const parsed = cameraCaptureHelperSchema.safeParse(parseJson(outcome.lastLine));
      if (!parsed.success) return { ok: false, code: "capture_failed", message: "Camera capture failed." };
      if (!parsed.data.ok) return { ok: false, code: parsed.data.code, message: parsed.data.message };
      const info = await ports.stat(capturePath).catch(() => null);
      if (!info?.isFile || info.size > DOCUMENT_SCAN_MAX_FILE_BYTES) return { ok: false, code: "unreadable", message: "Captured photo is missing or too large." };
      const thumbnail = await ports.thumbnail(capturePath).catch(() => null);
      if (!thumbnail) return { ok: false, code: "unreadable", message: "Captured photo could not be read as an image." };
      if (capture.signal.aborted) return cancelled;
      if (state.pages.size >= DOCUMENT_SCAN_MAX_PAGES) return { ok: false, message: "The scan already has the maximum number of pages." };
      const pageId = newId();
      const name = `${parsed.data.deviceName || "Camera"}.jpg`;
      const result = documentScanCameraCaptureResultSchema.safeParse({
        ok: true, page: { pageId, name, thumbnail: thumbnail.dataUrl, width: thumbnail.width, height: thumbnail.height },
        deviceId: parsed.data.deviceId, deviceName: parsed.data.deviceName, kind: parsed.data.kind, lensSmudge: parsed.data.lensSmudge ?? null,
      });
      if (!result.success) return { ok: false, message: "Could not read camera capture output." };
      state.captureFolders.add(captureFolder);
      state.pages.set(pageId, { path: capturePath, name, captureFolder });
      keepCapture = true;
      return result.data;
    } catch {
      return capture.signal.aborted ? cancelled : { ok: false, code: "capture_failed", message: "Camera capture failed." };
    } finally {
      if (state.capture === capture) state.capture = null;
      if (captureFolder && !keepCapture) await ports.removeFolder(captureFolder);
    }
  };

  const run = async (
    ownerId: number, rawRequest: unknown, sendProgress: (progress: DocumentScanProgress) => void, runOptions?: DocumentScanRunOptions,
  ): Promise<DocumentScanRunResult> => {
    const parsed = documentScanRunRequestSchema.safeParse(rawRequest);
    const fallbackJobId = documentScanIdSchema.safeParse((rawRequest as { jobId?: unknown } | null)?.jobId);
    const jobIdForError = fallbackJobId.success ? fallbackJobId.data : "invalid-job";
    if (!parsed.success) return { ok: false, jobId: jobIdForError, message: "The scan request was not valid." };
    const request = parsed.data;
    const state = owner(ownerId);
    while (state.job) {
      if (!state.job.controller.signal.aborted) return { ok: false, jobId: request.jobId, message: "A scan is already running." };
      await state.job.settled;
    }
    if (owners.get(ownerId) !== state) return { ok: false, jobId: request.jobId, cancelled: true, message: DOCUMENT_SCAN_CANCELLED_MESSAGE };
    if (state.capture || state.choice) return { ok: false, jobId: request.jobId, message: "Adding pages is still in progress." };
    const files: ChosenFile[] = [];
    for (const page of request.pages) {
      const file = state.pages.get(page.pageId);
      if (!file) return { ok: false, jobId: request.jobId, message: "A page is no longer chosen; choose the images again." };
      files.push(file);
    }
    if (new Set(request.pages.map((page) => page.pageId)).size !== request.pages.length) {
      return { ok: false, jobId: request.jobId, message: "A page appears twice." };
    }
    const controller = new AbortController();
    let settle!: () => void;
    const job = { jobId: request.jobId, controller, settled: new Promise<void>((resolve) => (settle = resolve)) };
    state.job = job;
    const started = Date.now();
    const stillWanted = () => !controller.signal.aborted && owners.get(ownerId) === state;
    const cancelledAnswer = () => {
      log(`[document-scan] cancelled after ${Date.now() - started}ms`);
      return { ok: false as const, jobId: request.jobId, cancelled: true as const, message: DOCUMENT_SCAN_CANCELLED_MESSAGE };
    };
    let folder: string | null = null;
    let keepFolder = false;
    try {
      const helper = await ports.helperPath();
      if (!helper) return { ok: false, jobId: request.jobId, message: DOCUMENT_SCAN_UNAVAILABLE_MESSAGE };
      if (!stillWanted()) return cancelledAnswer();
      await dropResult(state);
      const jobFolder = await ports.createJobFolder();
      folder = jobFolder;
      if (!stillWanted()) return cancelledAnswer();
      const previews = join(jobFolder, "previews");
      const pdfPath = join(jobFolder, "scan.pdf");
      const manifestPath = join(jobFolder, "manifest.json");
      const autoDeskew = (runOptions?.autoDeskew ?? request.autoDeskew) === true;
      await ports.writeFile(manifestPath, JSON.stringify({
        pages: request.pages.map((page, index) => ({
          source: files[index]!.path, rotation: page.rotation, crop: page.crop, ...(autoDeskew ? { autoDeskew: true } : {}),
        })),
      }));
      const timeoutMs = Math.min(DOCUMENT_SCAN_MAX_TIMEOUT_MS, DOCUMENT_SCAN_BASE_TIMEOUT_MS + DOCUMENT_SCAN_PAGE_TIMEOUT_MS * request.pages.length);
      const args = ["--scan-pdf", manifestPath, "--output", pdfPath, "--previews", previews, ...(autoDeskew ? ["--auto-deskew"] : [])];
      const outcome = await ports.runHelper(helper, args, {
        signal: controller.signal, timeoutMs,
        onLine: (line) => {
          const progress = helperProgressSchema.safeParse(parseJson(line));
          if (progress.success && !controller.signal.aborted) sendProgress({ jobId: request.jobId, done: progress.data.index + 1, pageCount: progress.data.pageCount });
        },
      });
      if (!stillWanted()) return cancelledAnswer();
      if (outcome.stopped) return { ok: false, jobId: request.jobId, message: DOCUMENT_SCAN_TIMEOUT_MESSAGE };
      const result = helperResultSchema.safeParse(parseJson(outcome.lastLine));
      if (!result.success) return { ok: false, jobId: request.jobId, message: "Scanning failed." };
      if (!result.data.ok) {
        log(`[document-scan] failed (${result.data.code}) after ${Date.now() - started}ms`);
        return { ok: false, jobId: request.jobId, message: result.data.message, ...(result.data.page ? { page: result.data.page } : {}) };
      }
      if (result.data.pages.length !== request.pages.length) return { ok: false, jobId: request.jobId, message: "Scanning failed." };
      const pages: DocumentScanResultPage[] = [];
      const analysis: DocumentScanPageAnalysis[] = [];
      for (const [index, page] of result.data.pages.entries()) {
        const bytes = await ports.readFile(join(previews, page.preview));
        const structuredText = page.structuredText?.slice(0, DOCUMENT_SCAN_MAX_STRUCTURED_TEXT);
        const barcodes = (page.barcodes ?? []).slice(0, DOCUMENT_SCAN_MAX_BARCODES).flatMap((barcode) => {
          const parsed = documentScanBarcodeSchema.safeParse({ ...barcode, payload: barcode.payload.slice(0, DOCUMENT_SCAN_MAX_BARCODE_PAYLOAD) });
          return parsed.success ? [parsed.data] : [];
        });
        pages.push({
          page: index + 1, pageId: request.pages[index]!.pageId,
          preview: `data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}`,
          text: page.pdfText, width: page.width, height: page.height,
          ...(structuredText ? { structuredText } : {}),
          ...(barcodes.length ? { barcodes } : {}),
        });
        analysis.push({ page: index + 1, ...(structuredText ? { structuredText } : {}), barcodes });
      }
      const pdfBytes = await ports.fileSize(pdfPath);
      if (!stillWanted()) return cancelledAnswer();
      const resultId = newId();
      state.result = { resultId, folder: jobFolder, pdfPath, analysis };
      keepFolder = true;
      log(`[document-scan] assembled ${pages.length} page(s), ${pdfBytes} bytes in ${Date.now() - started}ms`);
      return { ok: true, jobId: request.jobId, resultId, pdfBytes, pages };
    } catch { return { ok: false, jobId: request.jobId, message: "Scanning failed." }; }
    finally { if (folder && !keepFolder) await ports.removeFolder(folder); if (state.job === job) state.job = null; settle(); }
  };

  const cancel = async (ownerId: number, jobId: unknown): Promise<void> => {
    const state = owners.get(ownerId);
    if (state?.job && state.job.jobId === jobId) state.job.controller.abort();
  };
  const save = async (ownerId: number, resultId: unknown): Promise<DocumentScanSaveResult> => {
    const state = owners.get(ownerId);
    const result = state?.result;
    if (!state || !result || result.resultId !== resultId) return { ok: false, message: "This PDF is no longer available; create it again." };
    const target = await ports.pickSavePath("Scanned document.pdf");
    if (!target) return { ok: false, cancelled: true };
    try { await ports.copyFile(result.pdfPath, target); } catch { return { ok: false, message: "The PDF could not be saved there." }; }
    if (state.result === result) await dropResult(state);
    return { ok: true, fileName: basename(target) };
  };
  const discard = async (ownerId: number, rawRequest: unknown): Promise<void> => {
    const request = documentScanDiscardRequestSchema.safeParse(rawRequest);
    const state = owners.get(ownerId);
    if (!request.success || !state) return;
    const cleanup = !request.data.resultId || state.result?.resultId === request.data.resultId ? dropResult(state) : undefined;
    if (request.data.releaseSelection) {
      state.capture?.abort();
      state.capture = null;
      state.choice = null;
      state.job?.controller.abort();
      state.pages.clear();
      await dropCaptureFolders(state);
    }
    await cleanup;
  };
  const release = async (ownerId: number): Promise<void> => {
    const state = owners.get(ownerId);
    if (!state) return;
    owners.delete(ownerId);
    state.capture?.abort();
    state.job?.controller.abort();
    await Promise.all([dropResult(state), dropCaptureFolders(state)]);
  };
  const releaseAll = async (): Promise<void> => { await Promise.all([...owners.keys()].map((ownerId) => release(ownerId))); };
  const getResultAnalysis = (ownerId: number, resultId: string): DocumentScanPageAnalysis[] | null => {
    const state = owners.get(ownerId);
    return state?.result?.resultId === resultId ? state.result.analysis : null;
  };
  return { choose, listCameras, captureCameraPage, getResultAnalysis, run, cancel, save, discard, release, releaseAll };
}
export type DocumentScan = ReturnType<typeof createDocumentScan>;
