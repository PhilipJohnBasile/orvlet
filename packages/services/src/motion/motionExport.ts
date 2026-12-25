// Bounded MP4 export job for one stored motion version (specs/editable-motion.md, "MP4 export").
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, open, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  evaluateMotionExportFrame,
  motionDurationMs,
  motionExportDisclosures,
  motionFrameCount,
  type MotionDisclosure,
  type MotionDocument,
} from "@orvlet/shared/motion";
import { ftypBox, h264Config, encodeIdrPicture, lengthPrefixed, mdatHeader, moovBox } from "./motionMp4.js";
import { renderMotionFrame, type RasterAsset } from "./motionRaster.js";

export const MOTION_EXPORT_MAX_BYTES = 256 * 1024 * 1024;

export class MotionExportError extends Error {
  readonly code: "disclosures" | "exists" | "destination" | "too-large" | "aborted";
  readonly disclosures: MotionDisclosure[];
  constructor(code: MotionExportError["code"], message: string, disclosures: MotionDisclosure[] = []) {
    super(message);
    this.name = "MotionExportError";
    this.code = code;
    this.disclosures = disclosures;
  }
}

export interface MotionExportInput {
  document: MotionDocument;
  assets: ReadonlyMap<string, RasterAsset>;
  destinationPath: string;
  acceptDisclosures?: boolean;
  signal?: AbortSignal;
  onProgress?: (frame: number, frames: number) => void;
}

export interface MotionExportOutput {
  path: string;
  bytes: number;
  sha256: string;
  frames: number;
  fps: number;
  width: number;
  height: number;
  durationMs: number;
  acceptedDisclosures: MotionDisclosure[];
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export async function exportMotionToMp4(input: MotionExportInput): Promise<MotionExportOutput> {
  const { document, destinationPath, signal } = input;
  if (!isAbsolute(destinationPath) || !destinationPath.toLowerCase().endsWith(".mp4"))
    throw new MotionExportError("destination", "Choose an absolute .mp4 destination.");
  const folder = dirname(destinationPath);
  const folderStat = await stat(folder).catch(() => null);
  if (!folderStat?.isDirectory()) throw new MotionExportError("destination", "The destination folder does not exist.");
  const existing = await stat(destinationPath).catch(() => null);
  if (existing) throw new MotionExportError("exists", "The destination already exists and was not replaced.");
  const disclosures = motionExportDisclosures(document);
  if (disclosures.length > 0 && !input.acceptDisclosures)
    throw new MotionExportError(
      "disclosures",
      "This animation uses features the exporter cannot draw faithfully; review them before exporting.",
      disclosures,
    );
  const frames = motionFrameCount(document);
  const estimate = frames * Math.ceil(document.width / 16) * Math.ceil(document.height / 16) * 390;
  if (estimate > MOTION_EXPORT_MAX_BYTES)
    throw new MotionExportError("too-large", "The export would exceed the 256 MiB limit; shorten it or lower the size.");
  const config = h264Config(document.width, document.height);
  const part = join(folder, `.${basename(destinationPath)}.${randomBytes(6).toString("hex")}.part`);
  const handle = await open(part, "wx", 0o600);
  let closed = false;
  try {
    const ftyp = ftypBox();
    await handle.write(ftyp);
    await handle.write(mdatHeader(0));
    const sizes: number[] = [];
    let payload = 0;
    for (let index = 0; index < frames; index += 1) {
      if (signal?.aborted) throw new MotionExportError("aborted", "The export was cancelled.");
      const frame = evaluateMotionExportFrame(document, index);
      const sample = lengthPrefixed(encodeIdrPicture(renderMotionFrame(frame, input.assets), index));
      
      await handle.write(sample);
      sizes.push(sample.length);
      payload += sample.length;
      if (payload > MOTION_EXPORT_MAX_BYTES) throw new MotionExportError("too-large", "The export exceeded the 256 MiB limit.");
      input.onProgress?.(index + 1, frames);
    }
    await handle.write(moovBox({ config, fps: document.fps, sampleSizes: sizes, firstSampleOffset: ftyp.length + 8 }));
    await handle.write(mdatHeader(payload), 0, 8, ftyp.length);
    await handle.sync();
    await handle.close();
    closed = true;
    if (signal?.aborted) throw new MotionExportError("aborted", "The export was cancelled.");
    try {
      await link(part, destinationPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new MotionExportError("exists", "The destination already exists and was not replaced.");
      throw error;
    }
    await unlink(part);
    const bytes = (await stat(destinationPath)).size;
    return {
      path: destinationPath,
      bytes,
      sha256: await hashFile(destinationPath),
      frames,
      fps: document.fps,
      width: document.width,
      height: document.height,
      durationMs: motionDurationMs(document),
      acceptedDisclosures: disclosures,
    };
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await unlink(part).catch(() => undefined);
    throw error;
  }
}
