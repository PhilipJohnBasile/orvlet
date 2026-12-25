// Annotate page (specs/task-quick-actions.md §10): capture the visible Browser or Preview pane
// through the window capture the platform already offers, crop it to the pane, and hand it to the
// focused composer's sketch editor. Nothing is uploaded.
import type { IPlatformService } from "@orvlet/shared";
import { requestAnnotateImageForChat } from "@/lib/taskQuickActionEvents.js";

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The pane's rectangle in the captured image's pixels. The capture covers the window viewport;
 * the scale comes from the image size, so device pixel ratio and zoom are both accounted for.
 */
export function resolveCaptureCropRect(
  element: { left: number; top: number; width: number; height: number },
  viewport: { width: number; height: number },
  image: { width: number; height: number },
): CropRect | null {
  if (viewport.width <= 0 || viewport.height <= 0) return null;
  const scaleX = image.width / viewport.width;
  const scaleY = image.height / viewport.height;
  const left = Math.max(0, Math.round(element.left * scaleX));
  const top = Math.max(0, Math.round(element.top * scaleY));
  const right = Math.min(image.width, Math.round((element.left + element.width) * scaleX));
  const bottom = Math.min(image.height, Math.round((element.top + element.height) * scaleY));
  if (right - left < 2 || bottom - top < 2) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The captured image could not be decoded."));
    image.src = url;
  });
}

export function canAnnotatePage(platform: Pick<IPlatformService, "captureWindowScreenshot"> | null | undefined): boolean {
  return typeof platform?.captureWindowScreenshot === "function";
}

export type AnnotatePageResult = "opened" | "no-composer" | "failed";

/**
 * Waits for the menu that was just chosen from to close before the capture. A timer, not animation
 * frames: frames do not run while the window is occluded, and the capture must still settle.
 */
const MENU_CLOSE_WAIT_MS = 200;
function waitForMenuToClose(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, MENU_CLOSE_WAIT_MS));
}

export async function annotateVisiblePane(params: {
  platform: Pick<IPlatformService, "captureWindowScreenshot">;
  element: HTMLElement;
  workspaceKey: string;
  imageName: string;
}): Promise<AnnotatePageResult> {
  if (!params.platform.captureWindowScreenshot) return "failed";
  await waitForMenuToClose();
  const capture = await params.platform.captureWindowScreenshot();
  if (!capture) return "failed";
  const image = await loadImage(`data:${capture.contentType};base64,${capture.dataBase64}`);
  const rect = params.element.getBoundingClientRect();
  const crop = resolveCaptureCropRect(
    { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    { width: window.innerWidth, height: window.innerHeight },
    { width: image.naturalWidth, height: image.naturalHeight },
  );
  if (!crop) return "failed";
  const canvas = document.createElement("canvas");
  canvas.width = crop.width;
  canvas.height = crop.height;
  const context = canvas.getContext("2d");
  if (!context) return "failed";
  context.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) return "failed";
  const imageUrl = URL.createObjectURL(blob);
  const handled = requestAnnotateImageForChat({
    workspaceKey: params.workspaceKey,
    imageUrl,
    imageName: params.imageName,
  });
  if (!handled) {
    URL.revokeObjectURL(imageUrl);
    return "no-composer";
  }
  return "opened";
}
