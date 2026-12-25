// Screenshot crop of a picked element (specs/browser-use.md, "Pick element"): the window capture
// the platform already offers, cropped to the element's visible box inside the Browser pane.
import type { IPlatformService } from "@orvlet/shared";
import { resolveCaptureCropRect, type CropRect } from "@/lib/annotatePage.js";
import type { WebElementRect } from "@/lib/webElementContext.js";

export const ELEMENT_CROP_PADDING_PX = 8;
export const ELEMENT_CROP_MAX_EDGE_PX = 800;

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The element's visible box in the captured image's pixels, or null when none of it is visible.
 * `element` is in the page's CSS pixels; the page's `viewport` fills `webview` (in the window's
 * CSS pixels), so zoom and responsive scaling are covered by their ratio. Pure.
 */
export function resolveElementCropRect(input: {
  element: WebElementRect;
  viewport: { width: number; height: number };
  webview: Box;
  window: { width: number; height: number };
  image: { width: number; height: number };
  padding?: number;
}): CropRect | null {
  const { element, viewport, webview } = input;
  if (viewport.width <= 0 || viewport.height <= 0 || webview.width <= 0 || webview.height <= 0) return null;
  const padding = input.padding ?? ELEMENT_CROP_PADDING_PX;
  const scaleX = webview.width / viewport.width;
  const scaleY = webview.height / viewport.height;
  const left = Math.max(webview.left, webview.left + (element.x - padding) * scaleX);
  const top = Math.max(webview.top, webview.top + (element.y - padding) * scaleY);
  const right = Math.min(webview.left + webview.width, webview.left + (element.x + element.width + padding) * scaleX);
  const bottom = Math.min(webview.top + webview.height, webview.top + (element.y + element.height + padding) * scaleY);
  if (right - left < 2 || bottom - top < 2) return null;
  return resolveCaptureCropRect({ left, top, width: right - left, height: bottom - top }, input.window, input.image);
}

/** Output size for a crop: at most `maxEdge` on the longest edge, never upscaled. Pure. */
export function scaleCropSize(crop: { width: number; height: number }, maxEdge = ELEMENT_CROP_MAX_EDGE_PX) {
  const longest = Math.max(crop.width, crop.height);
  const factor = longest > maxEdge ? maxEdge / longest : 1;
  return { width: Math.max(1, Math.round(crop.width * factor)), height: Math.max(1, Math.round(crop.height * factor)) };
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The captured image could not be decoded."));
    image.src = url;
  });
}

/** Waits for the page to repaint without the picker overlay. A timer: frames stop when occluded. */
const REPAINT_WAIT_MS = 150;

/** Captures the window and returns the element crop as a PNG file, or null. */
export async function captureWebElementCrop(params: {
  platform: Pick<IPlatformService, "captureWindowScreenshot">;
  webviewElement: HTMLElement;
  element: WebElementRect;
  viewport: { width: number; height: number };
  fileName: string;
  isCurrent?: () => boolean;
}): Promise<File | null> {
  const isCurrent = params.isCurrent ?? (() => true);
  if (!params.platform.captureWindowScreenshot || !isCurrent()) return null;
  await new Promise((resolve) => window.setTimeout(resolve, REPAINT_WAIT_MS));
  if (!isCurrent()) return null;
  const capture = await params.platform.captureWindowScreenshot();
  if (!capture || !isCurrent()) return null;
  const image = await loadImage(`data:${capture.contentType};base64,${capture.dataBase64}`);
  if (!isCurrent()) return null;
  const rect = params.webviewElement.getBoundingClientRect();
  const crop = resolveElementCropRect({
    element: params.element,
    viewport: params.viewport,
    webview: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    window: { width: window.innerWidth, height: window.innerHeight },
    image: { width: image.naturalWidth, height: image.naturalHeight },
  });
  if (!crop) return null;
  const size = scaleCropSize(crop);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, size.width, size.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return blob && isCurrent() ? new File([blob], params.fileName, { type: "image/png" }) : null;
}
