/** Payloads for a renderer's own embedded browser guest. Main checks ownership before use. */
export interface BrowserPreviewNavigation {
  webContentsId: number;
  url: string;
}

export interface BrowserPreviewResources {
  webContentsId: number;
  urls: string[];
}

export interface CaptureBrowserGuestPageClip {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
}

export interface CaptureBrowserGuestPdfOptions {
  printBackground?: boolean;
  preferCSSPageSize?: boolean;
  landscape?: boolean;
}

export interface CaptureBrowserGuestPageRequest {
  /** Guest `WebContents` ID returned by `<webview>.getWebContentsId()`. */
  webContentsId: number;
  /** Optional guest CSS px bounding box to crop from the captured PNG frame. */
  clip?: CaptureBrowserGuestPageClip;
  /** Output format; defaults to `"png"`. */
  format?: "png" | "pdf";
  /** Optional PDF rendering options when `format === "pdf"`. */
  pdfOptions?: CaptureBrowserGuestPdfOptions;
}

export type CaptureBrowserGuestPageError =
  | "guest_not_found"
  | "guest_not_owned"
  | "invalid_request"
  | "capture_in_progress"
  | "capture_timeout"
  | "capture_failed"
  | "clip_out_of_view"
  | "pdf_not_supported";

export interface CaptureBrowserGuestPageResult {
  success: boolean;
  data?: ArrayBuffer;
  mimeType?: "image/png" | "application/pdf";
  width?: number;
  height?: number;
  error?: CaptureBrowserGuestPageError;
}
