// Embedded browser PNG / PDF page export helper (specs/browser-local-servers.md, row 3319).
// PNG frames always capture in Main (avoiding renderer <webview>.capturePage() crashes); PDF export
// uses Main PDF capture when requested or falls back to <webview>.printToPDF(), validates magic
// headers, and writes through the existing saveFile dialog without mutating guest viewport metrics.
import type { SaveFileRequest, SaveFileResult } from "@orvlet/shared";
import { isDefaultBrowserOpenableUrl } from "@/embeddedBrowserHelpers.js";
import type {
  CaptureBrowserGuestPageRequest,
  CaptureBrowserGuestPageResult,
} from "./browserElementScreenshot.js";

export type BrowserPageExportKind = "pdf" | "png";

export type BrowserPageExportResult =
  | { status: "saved"; path: string }
  | { status: "canceled" }
  | { status: "failed"; error: string };

export interface BrowserPageExportWebview {
  /** Guest WebContents ID (valid after `dom-ready`) used by Main capture/export. */
  getWebContentsId(): number;
  printToPDF?(options: {
    printBackground?: boolean;
    preferCSSPageSize?: boolean;
  }): Promise<Uint8Array>;
  getTitle(): string;
}

const ORVLET_LOCAL_PREVIEW_PROTOCOL = "orvlet-local-preview:";
const MAX_FILE_STEM_LENGTH = 120;
// Characters disallowed in macOS / Linux / Windows filenames plus Unicode control characters.
const UNSAFE_FILE_NAME_CHARS = /[\\/:*?"<>|\p{Cc}]+/gu;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;

/** Builds a safe cross-platform suggested export filename from the page title, falling back to `page`. */
export function browserExportFileName(title: string, kind: BrowserPageExportKind): string {
  const stem = title
    .replace(UNSAFE_FILE_NAME_CHARS, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^\.+/u, "")
    .slice(0, MAX_FILE_STEM_LENGTH)
    .trim();
  return `${stem || "page"}.${kind}`;
}

/** True for exportable web (`http:` / `https:`), local `file:`, and signed `orvlet-local-preview:` pages. */
export function canExportBrowserPage(url: string): boolean {
  if (!url) return false;
  if (isDefaultBrowserOpenableUrl(url)) return true;
  try {
    return new URL(url).protocol === ORVLET_LOCAL_PREVIEW_PROTOCOL;
  } catch {
    return false;
  }
}

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function hasValidExportSignature(data: ArrayBuffer, kind: BrowserPageExportKind): boolean {
  const view = new Uint8Array(data);
  const expected = kind === "png" ? PNG_SIGNATURE : PDF_SIGNATURE;
  if (view.byteLength < expected.length) return false;
  return expected.every((byte, index) => view[index] === byte);
}

async function readExportBytes({
  captureGuestPage,
  kind,
  preferMainPdfCapture,
  webview,
}: {
  captureGuestPage: (
    request: CaptureBrowserGuestPageRequest,
  ) => Promise<CaptureBrowserGuestPageResult>;
  kind: BrowserPageExportKind;
  preferMainPdfCapture?: boolean;
  webview: BrowserPageExportWebview;
}): Promise<ArrayBuffer> {
  if (kind === "pdf" && !preferMainPdfCapture && typeof webview.printToPDF === "function") {
    const pdfBytes = await webview.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
    });
    const buffer = toOwnedArrayBuffer(pdfBytes);
    if (!hasValidExportSignature(buffer, "pdf")) {
      throw new Error("invalid_pdf_output");
    }
    return buffer;
  }
  const webContentsId = webview.getWebContentsId();
  if (!Number.isSafeInteger(webContentsId) || webContentsId <= 0) {
    throw new Error("guest_not_ready");
  }
  const captured = await captureGuestPage({
    webContentsId,
    format: kind,
    ...(kind === "pdf"
      ? { pdfOptions: { printBackground: true, preferCSSPageSize: true } }
      : {}),
  });
  if (!captured.success || !captured.data) {
    throw new Error(captured.error ?? "capture_failed");
  }
  if (!hasValidExportSignature(captured.data, kind)) {
    throw new Error(kind === "png" ? "invalid_png_output" : "invalid_pdf_output");
  }
  return captured.data;
}

export async function exportBrowserPage({
  captureGuestPage,
  kind,
  preferMainPdfCapture,
  saveFile,
  webview,
}: {
  captureGuestPage: (
    request: CaptureBrowserGuestPageRequest,
  ) => Promise<CaptureBrowserGuestPageResult>;
  kind: BrowserPageExportKind;
  /** Route PDF export through Main `captureGuestPage({ format: "pdf" })` when true. */
  preferMainPdfCapture?: boolean;
  saveFile: (request: SaveFileRequest) => Promise<SaveFileResult>;
  webview: BrowserPageExportWebview;
}): Promise<BrowserPageExportResult> {
  try {
    const data = await readExportBytes({
      captureGuestPage,
      kind,
      ...(preferMainPdfCapture !== undefined ? { preferMainPdfCapture } : {}),
      webview,
    });
    const saved = await saveFile({
      data,
      suggestedName: browserExportFileName(webview.getTitle(), kind),
    });
    if (saved.canceled) return { status: "canceled" };
    if (!saved.success || !saved.path) {
      return { status: "failed", error: saved.error ?? "save_failed" };
    }
    return { status: "saved", path: saved.path };
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
