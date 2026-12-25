import { ipcMain, webContents } from "electron";

export const CAPTURE_BROWSER_GUEST_PAGE_CHANNEL = "orvlet:capture-browser-guest-page";

/** Bounded wait so a hidden/occluded guest frame never deadlocks renderer export state. */
export const CAPTURE_DEADLINE_MS = 15_000;

/**
 * Maximum total time an in-flight capture that timed out may hold the per-guest lock before
 * Main forcibly releases the slot so the guest does not become permanently uncapturable.
 */
export const LATE_CAPTURE_RELEASE_MS = 2 * CAPTURE_DEADLINE_MS;

const PDF_MAGIC_BYTES = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-

import type {
  CaptureBrowserGuestPageClip, CaptureBrowserGuestPageRequest, CaptureBrowserGuestPageResult,
} from "@orvlet/shared";
export type {
  CaptureBrowserGuestPageClip,
  CaptureBrowserGuestPageError,
  CaptureBrowserGuestPdfOptions,
  CaptureBrowserGuestPageRequest,
  CaptureBrowserGuestPageResult,
} from "@orvlet/shared";

export interface CapturableNativeImage {
  getSize(): { width: number; height: number };
  crop(rect: { x: number; y: number; width: number; height: number }): CapturableNativeImage;
  toPNG(): Uint8Array;
}

export interface CapturableGuestWebContents {
  isDestroyed(): boolean;
  hostWebContents?: { id: number } | null;
  once(event: "destroyed", listener: () => void): void;
  removeListener(event: "destroyed", listener: () => void): void;
  capturePage(): Promise<CapturableNativeImage>;
  printToPDF?(options: {
    printBackground?: boolean;
    preferCSSPageSize?: boolean;
    landscape?: boolean;
  }): Promise<Uint8Array>;
}

export interface CaptureGuestSenderEvent {
  sender: {
    id: number;
    isDestroyed?: () => boolean;
    mainFrame?: unknown;
  };
  senderFrame?: unknown;
}

export interface BrowserGuestCaptureLogger {
  warn: (...args: unknown[]) => void;
}

export interface BrowserGuestCaptureHandlerOptions {
  logger: BrowserGuestCaptureLogger;
  getGuestById?: (webContentsId: number) => CapturableGuestWebContents | undefined;
  deadlineMs?: number;
  lateReleaseMs?: number;
}

/**
 * Converts a guest CSS pixel clip rectangle into actual frame pixels using empirical scaling
 * (`image.width / viewportWidth`, `image.height / viewportHeight`). Using the measured ratio
 * handles Retina backing stores, fractional DPR (125% / 150%), virtual/freeform DPR=1 surfaces,
 * and desktop zoom uniformly. Outward rounding (`floor`/`ceil`) prevents clipped 1px borders;
 * regions outside the frame are clamped, returning `null` when nothing remains visible.
 */
export function resolveGuestCaptureCropRect(
  clip: CaptureBrowserGuestPageClip,
  image: { width: number; height: number },
): { x: number; y: number; width: number; height: number } | null {
  const values = [
    clip.x,
    clip.y,
    clip.width,
    clip.height,
    clip.viewportWidth,
    clip.viewportHeight,
    image.width,
    image.height,
  ];
  if (
    !values.every(Number.isFinite) ||
    clip.viewportWidth <= 0 ||
    clip.viewportHeight <= 0 ||
    clip.width <= 0 ||
    clip.height <= 0 ||
    image.width <= 0 ||
    image.height <= 0
  ) {
    return null;
  }
  const scaleX = image.width / clip.viewportWidth;
  const scaleY = image.height / clip.viewportHeight;
  const left = Math.max(0, Math.floor(clip.x * scaleX));
  const top = Math.max(0, Math.floor(clip.y * scaleY));
  const right = Math.min(image.width, Math.ceil((clip.x + clip.width) * scaleX));
  const bottom = Math.min(image.height, Math.ceil((clip.y + clip.height) * scaleY));
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PDF_MAGIC_BYTES.length) return false;
  return PDF_MAGIC_BYTES.every((byte, index) => bytes[index] === byte);
}

function isValidClip(clip: unknown): clip is CaptureBrowserGuestPageClip {
  if (!clip || typeof clip !== "object") return false;
  const candidate = clip as Record<string, unknown>;
  return (
    typeof candidate.x === "number" &&
    typeof candidate.y === "number" &&
    typeof candidate.width === "number" &&
    typeof candidate.height === "number" &&
    typeof candidate.viewportWidth === "number" &&
    typeof candidate.viewportHeight === "number"
  );
}

/**
 * Creates a Main-side guest capture/export handler with strict `hostWebContents` ownership checks,
 * per-guest serialization, bounded capture deadlines, and `LATE_CAPTURE_RELEASE_MS` safety release.
 */
export function createBrowserGuestPageCaptureHandler(
  options: BrowserGuestCaptureHandlerOptions,
) {
  const inFlightCaptures = new Map<number, { late: boolean }>();
  const getGuestById =
    options.getGuestById ??
    ((id: number) => webContents.fromId(id) as unknown as CapturableGuestWebContents | undefined);
  const deadlineMs = options.deadlineMs ?? CAPTURE_DEADLINE_MS;
  const lateReleaseMs = Math.max(deadlineMs, options.lateReleaseMs ?? LATE_CAPTURE_RELEASE_MS);

  const handleCapture = async (
    event: CaptureGuestSenderEvent,
    payload: CaptureBrowserGuestPageRequest,
  ): Promise<CaptureBrowserGuestPageResult> => {
    if (!payload || typeof payload !== "object") {
      return { success: false, error: "invalid_request" };
    }
    const guestId = payload.webContentsId;
    if (typeof guestId !== "number" || !Number.isSafeInteger(guestId) || guestId <= 0) {
      return { success: false, error: "guest_not_found" };
    }
    const format = payload.format ?? "png";
    if (format !== "png" && format !== "pdf") {
      return { success: false, error: "invalid_request" };
    }
    if (payload.clip !== undefined && !isValidClip(payload.clip)) {
      return { success: false, error: "invalid_request" };
    }

    const pdf = payload.pdfOptions;
    if (pdf !== undefined && (
      format !== "pdf" || !pdf || typeof pdf !== "object" || Array.isArray(pdf) ||
      Object.entries(pdf).some(([key, value]) =>
        !["printBackground", "preferCSSPageSize", "landscape"].includes(key) || typeof value !== "boolean")
    )) return { success: false, error: "invalid_request" };
    if (format === "pdf" && payload.clip !== undefined) return { success: false, error: "invalid_request" };

    if (event.sender.isDestroyed?.()) {
      return { success: false, error: "guest_not_owned" };
    }
    if (
      event.senderFrame !== undefined &&
      event.sender.mainFrame !== undefined &&
      event.senderFrame !== event.sender.mainFrame
    ) {
      return { success: false, error: "guest_not_owned" };
    }

    const guest = getGuestById(guestId);
    if (!guest || guest.isDestroyed()) {
      return { success: false, error: "guest_not_found" };
    }
    // Never allow renderer A to capture or export a guest hosted by renderer B.
    if (guest.hostWebContents?.id !== event.sender.id) {
      options.logger.warn(
        `[capture-browser-guest-page] rejected capture for unowned guest=${guestId} sender=${event.sender.id}`,
      );
      return { success: false, error: "guest_not_owned" };
    }

    if (format === "pdf" && typeof guest.printToPDF !== "function") {
      return { success: false, error: "pdf_not_supported" };
    }

    const busy = inFlightCaptures.get(guestId);
    if (busy) {
      if (busy.late) {
        options.logger.warn(
          `[capture-browser-guest-page] rejected capture while timed-out operation is still settling guest=${guestId}`,
        );
      }
      return { success: false, error: "capture_in_progress" };
    }

    const entry = { late: false };
    inFlightCaptures.set(guestId, entry);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let lateRelease: ReturnType<typeof setTimeout> | undefined;

    const release = () => {
      if (lateRelease) clearTimeout(lateRelease);
      lateRelease = undefined;
      guest.removeListener("destroyed", release);
      if (inFlightCaptures.get(guestId) === entry) {
        inFlightCaptures.delete(guestId);
      }
    };
    guest.once("destroyed", release);

    const capturePromise =
      format === "pdf"
        ? (async () =>
            guest.printToPDF!({
              printBackground: payload.pdfOptions?.printBackground ?? true,
              preferCSSPageSize: payload.pdfOptions?.preferCSSPageSize ?? true,
              ...(payload.pdfOptions?.landscape !== undefined
                ? { landscape: payload.pdfOptions.landscape }
                : {}),
            }))()
        : (async () => guest.capturePage())();

    void capturePromise.then(release, release);

    try {
      const captured = await Promise.race([
        capturePromise,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("capture_timeout")), deadlineMs);
        }),
      ]);

      if (format === "pdf") {
        const pdfBytes = captured as Uint8Array;
        if (!(pdfBytes instanceof Uint8Array) || pdfBytes.byteLength === 0 || !hasPdfHeader(pdfBytes)) {
          return { success: false, error: "capture_failed" };
        }
        return {
          success: true,
          data: Uint8Array.from(pdfBytes).buffer,
          mimeType: "application/pdf",
        };
      }

      let frame = captured as CapturableNativeImage;
      const fullSize = frame.getSize();
      let finalWidth = fullSize.width;
      let finalHeight = fullSize.height;
      if (payload.clip) {
        const crop = resolveGuestCaptureCropRect(payload.clip, fullSize);
        if (!crop) return { success: false, error: "clip_out_of_view" };
        frame = frame.crop(crop);
        finalWidth = crop.width;
        finalHeight = crop.height;
      }
      const png = frame.toPNG();
      if (png.byteLength === 0) {
        return { success: false, error: "capture_failed" };
      }
      // Copy into an owned ArrayBuffer before IPC structured clone (Buffer may slice a shared pool).
      return {
        success: true,
        data: Uint8Array.from(png).buffer,
        mimeType: "image/png",
        width: finalWidth,
        height: finalHeight,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.logger.warn(
        `[capture-browser-guest-page] capture failed guest=${guestId} format=${format} error=${message}`,
      );
      if (message === "capture_timeout" && inFlightCaptures.get(guestId) === entry) {
        entry.late = true;
        lateRelease = setTimeout(() => {
          if (inFlightCaptures.get(guestId) !== entry) return;
          options.logger.warn(
            `[capture-browser-guest-page] forcing lock release after ${lateReleaseMs}ms for late capture guest=${guestId}`,
          );
          release();
        }, Math.max(0, lateReleaseMs - deadlineMs));
      }
      return {
        success: false,
        error: message === "capture_timeout" ? "capture_timeout" : "capture_failed",
      };
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  };

  return {
    handleCapture,
    isInFlight(webContentsId: number): boolean {
      return inFlightCaptures.has(webContentsId);
    },
  };
}

/**
 * Registers the Main-side guest capture/export IPC channel so human PNG export, cropped element
 * screenshots, and PDF exports never call `<webview>.capturePage()` from the renderer process.
 */
export function registerDesktopCaptureBrowserGuestPageIpcHandler(
  logger: BrowserGuestCaptureLogger,
  options?: Omit<BrowserGuestCaptureHandlerOptions, "logger">,
) {
  const controller = createBrowserGuestPageCaptureHandler({ ...options, logger });
  ipcMain.removeHandler(CAPTURE_BROWSER_GUEST_PAGE_CHANNEL);
  ipcMain.handle(
    CAPTURE_BROWSER_GUEST_PAGE_CHANNEL,
    (event, payload: CaptureBrowserGuestPageRequest) => controller.handleCapture(event, payload),
  );
  return controller;
}
