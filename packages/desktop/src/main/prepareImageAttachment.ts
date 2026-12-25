// Row 3133 & Row 3306: the host prepares an image for the composer. HEIC/HEIF becomes JPEG, and
// an image over the user's size limit is downscaled until it fits instead of being refused. On
// macOS, when the native `orvlet-image` helper (`packages/desktop/native/image/Raster.swift`) is
// executable, PNG/JPEG attachments use it first so Display P3 color profiles survive Lanczos
// downscaling instead of clamping to sRGB; unsupported formats or helper failures fall back
// cleanly to Electron `nativeImage` and `sips`. Output goes to the paste-attachments folder.
import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { nativeImage } from "electron";
import { getOrvletDataRootDir } from "@orvlet/services/node";
import type { PrepareImageAttachmentRequest, PrepareImageAttachmentResult } from "@orvlet/shared";
import { imageHelperCandidatePath } from "./desktopHostProcess.js";
import {
  extensionForMediaType,
  tryPrepareWithDisplayP3NativeHelper,
  type NativeImagePrepareDependencies,
} from "./prepareImageAttachmentNative.js";

const execFileAsync = promisify(execFile);
const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const MIN_EDGE = 64;
const JPEG_QUALITIES = [90, 80, 70, 55] as const;

export interface PrepareImageAttachmentDependencies extends NativeImagePrepareDependencies {
  readonly dataRootDir?: () => string;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Pure sizing step: the next scale to try after an encoding of `bytes` that must fit `maxBytes`. */
export function nextDownscaleFactor(bytes: number, maxBytes: number): number {
  const ratio = Math.sqrt(maxBytes / Math.max(bytes, 1));
  return Math.min(0.85, Math.max(0.3, ratio * 0.92));
}

export async function prepareImageAttachment(
  request: PrepareImageAttachmentRequest,
  deps: PrepareImageAttachmentDependencies = {},
): Promise<PrepareImageAttachmentResult> {
  const sourcePath = request?.sourcePath;
  if (typeof sourcePath !== "string" || !isAbsolute(sourcePath)) throw new Error("The image path must be absolute.");
  if (!Number.isFinite(request.maxBytes) || request.maxBytes < 64 * 1024) throw new Error("The image size limit is too small.");
  const info = await stat(sourcePath);
  if (!info.isFile()) throw new Error("The image is not a file.");
  if (info.size > MAX_SOURCE_BYTES) throw new Error("The image is larger than 512 MB and cannot be prepared.");
  const tooLarge = info.size > request.maxBytes;
  const forceJpeg = request.forceJpeg === true;
  const dataRootDir = deps.dataRootDir ?? getOrvletDataRootDir;

  // Row 3306: prefer macOS `orvlet-image` (`Raster.swift`) when executable so Display P3 color
  // profiles survive Lanczos downscaling instead of clamping to sRGB via Electron `nativeImage`.
  const nativePrepared = await tryPrepareWithDisplayP3NativeHelper({
    sourcePath,
    fileSize: info.size,
    maxBytes: request.maxBytes,
    forceJpeg,
    deps: {
      candidateHelperPath: imageHelperCandidatePath(),
      ...deps,
    },
  });
  if (nativePrepared) {
    const now = new Date();
    const dateDir = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join("-");
    const rootDir = join(dataRootDir(), "tmp", "paste-attachments", dateDir);
    await mkdir(rootDir, { recursive: true });
    const stem = basename(sourcePath, extname(sourcePath)).replace(/[\\/:\0]/gu, "-") || "image";
    const filename = `${stem}-${randomUUID().slice(0, 8)}${extensionForMediaType(nativePrepared.mediaType)}`;
    const localPath = join(rootDir, filename);
    await writeFile(localPath, nativePrepared.data, { flag: "wx" });
    return {
      filename,
      localPath,
      mimeType: nativePrepared.mediaType,
      sizeBytes: nativePrepared.data.byteLength,
      width: nativePrepared.width,
      height: nativePrepared.height,
      originalWidth: nativePrepared.originalWidth,
      originalHeight: nativePrepared.originalHeight,
      action: nativePrepared.resized || (tooLarge && !forceJpeg) ? "downscaled" : "converted",
    };
  }

  // On macOS createFromPath goes through the system image decoder, which reads HEIC; a buffer is decoded by
  // Chromium's decoders, which do not. sips is the last resort for a format neither knows.
  let decoded = nativeImage.createFromPath(sourcePath);
  if (decoded.isEmpty()) decoded = nativeImage.createFromBuffer(await readFile(sourcePath));
  if (decoded.isEmpty() && (deps.platform ?? process.platform) === "darwin") {
    const converted = join(dataRootDir(), "tmp", "paste-attachments", `sips-${randomUUID().slice(0, 8)}.jpg`);
    await mkdir(dirname(converted), { recursive: true });
    try {
      await execFileAsync("/usr/bin/sips", ["-s", "format", "jpeg", sourcePath, "--out", converted], { timeout: 60_000 });
      decoded = nativeImage.createFromPath(converted);
    } catch {
      // Falls through to the error below.
    }
  }
  if (decoded.isEmpty()) throw new Error(`${basename(sourcePath)} could not be decoded as an image on this computer.`);
  const original = decoded.getSize();

  let scale = 1;
  let output: Buffer | null = null;
  let width = original.width;
  let height = original.height;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const image =
      scale === 1
        ? decoded
        : decoded.resize({ width: Math.max(MIN_EDGE, Math.round(original.width * scale)), quality: "best" });
    const size = image.getSize();
    for (const quality of JPEG_QUALITIES) {
      const candidate = image.toJPEG(quality);
      if (candidate.byteLength <= request.maxBytes) {
        output = candidate;
        width = size.width;
        height = size.height;
        break;
      }
      if (attempt === 0 && quality === JPEG_QUALITIES[0]) scale = nextDownscaleFactor(candidate.byteLength, request.maxBytes);
    }
    if (output) break;
    scale = Math.max(0.1, scale * 0.8);
  }
  if (!output) throw new Error(`${basename(sourcePath)} could not be reduced to fit the image size limit.`);

  const now = new Date();
  const dateDir = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join("-");
  const rootDir = join(dataRootDir(), "tmp", "paste-attachments", dateDir);
  await mkdir(rootDir, { recursive: true });
  const stem = basename(sourcePath, extname(sourcePath)).replace(/[\\/:\0]/gu, "-") || "image";
  const filename = `${stem}-${randomUUID().slice(0, 8)}.jpg`;
  const localPath = join(rootDir, filename);
  await writeFile(localPath, output, { flag: "wx" });
  const downscaled = width !== original.width || height !== original.height;
  return {
    filename,
    localPath,
    mimeType: "image/jpeg",
    sizeBytes: output.byteLength,
    width,
    height,
    originalWidth: original.width,
    originalHeight: original.height,
    action: downscaled || (tooLarge && !forceJpeg) ? "downscaled" : "converted",
  };
}
