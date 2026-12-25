// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared Copy image, Save media file, and Reveal in Finder helpers for chat generated media,
// agent-read image previews, and Markdown media embeds. Uses IPlatformService with clean web
// fallbacks and never logs sensitive data URLs.
import type { IPlatformService } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/flac": "flac",
  "audio/webm": "weba",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-m4v": "m4v",
};

function sanitizeSuggestedFileName(name: string, fallbackExt: string): string {
  const base = name.split(/[\\/]/u).pop()?.trim() || "";
  const cleaned = base.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "-").slice(0, 120);
  if (!cleaned) return `media.${fallbackExt}`;
  return /\.[a-z0-9]{2,5}$/iu.test(cleaned) ? cleaned : `${cleaned}.${fallbackExt}`;
}

async function decodeSourceToBlob(src: string): Promise<Blob> {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`fetch_failed_${response.status}`);
  return response.blob();
}

async function blobToPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  if (typeof document === "undefined" || typeof Image === "undefined") return blob;
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("image_decode_failed"));
      element.src = objectUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth || 1;
    canvas.height = img.naturalHeight || 1;
    canvas.getContext("2d")?.drawImage(img, 0, 0);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!png) throw new Error("png_encode_failed");
    return png;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function copyMediaImageToClipboard(src: string): Promise<boolean> {
  if (!src || typeof navigator === "undefined" || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    toast("Could not copy image to the clipboard");
    return false;
  }
  try {
    const blob = await decodeSourceToBlob(src);
    const png = await blobToPngBlob(blob);
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    toast("Copied image to the clipboard");
    return true;
  } catch {
    toast("Could not copy image to the clipboard");
    return false;
  }
}

export async function saveMediaSourceFile(
  options: {
    src: string;
    suggestedName: string;
    mediaType?: string;
  },
  platform: Partial<Pick<IPlatformService, "saveFile">> | null | undefined,
): Promise<boolean> {
  try {
    const blob = await decodeSourceToBlob(options.src);
    const mime = (options.mediaType || blob.type || "application/octet-stream").toLowerCase();
    const ext = EXTENSION_BY_MIME[mime] ?? "bin";
    const filename = sanitizeSuggestedFileName(options.suggestedName, ext);
    if (platform?.saveFile) {
      const result = await platform.saveFile({
        data: await blob.arrayBuffer(),
        suggestedName: filename,
      });
      if (result.canceled) return false;
      if (!result.success) {
        toast(result.error || "Could not save file");
        return false;
      }
      toast(result.path ? `Saved ${result.path}` : `Saved ${filename}`);
      return true;
    }
    if (typeof document !== "undefined" && typeof URL?.createObjectURL === "function") {
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
      toast(`Downloaded ${filename}`);
      return true;
    }
  } catch {
    // Fall through to failure notice.
  }
  toast("Could not save file");
  return false;
}

export async function revealLocalMediaFile(
  filePath: string,
  platform: Partial<Pick<IPlatformService, "localFileAction">> | null | undefined,
): Promise<boolean> {
  if (!platform?.localFileAction || !filePath) return false;
  try {
    const result = await platform.localFileAction("reveal", filePath);
    if (!result.ok) {
      toast(result.error || "Could not reveal file");
      return false;
    }
    return true;
  } catch {
    toast("Could not reveal file");
    return false;
  }
}

export async function runNativeMediaFileAction(
  action: () => Promise<{ ok: boolean; error?: string }>,
  fallbackMessage: string,
): Promise<void> {
  try {
    const result = await action();
    if (!result.ok) toast(result.error || fallbackMessage);
  } catch {
    toast(fallbackMessage);
  }
}
