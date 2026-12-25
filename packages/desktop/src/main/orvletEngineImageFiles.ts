import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  ENGINE_IMAGE_ID_PATTERN,
  describeEngineImageFailure,
  engineImageOutputProblem,
  expectedEngineImageSize,
  pngDimensions,
  type EngineImageEntry,
} from "@orvlet/shared";

/**
 * The Orvlet Engine's images folder as the Images panel sees it (specs/orvlet-engine-images.md):
 * only file names of the engine's own pattern, resolved inside the folder, plain files only.
 */

/** Bytes of one image the panel reads (the engine writes at most 2048×2048 PNGs). */
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
/** Images the gallery lists (the engine keeps 200). */
const MAX_LISTED = 500;

/** The image's path inside the folder, or undefined for anything that is not an engine image name. */
export function resolveEngineImagePath(imagesDirectory: string, id: unknown): string | undefined {
  if (typeof id !== "string" || !ENGINE_IMAGE_ID_PATTERN.test(id)) return undefined;
  return join(imagesDirectory, id);
}

/** A plain file (not a link) of at most `MAX_IMAGE_BYTES`, in a folder that is not a link. */
export async function checkedEngineImage(imagesDirectory: string, id: unknown): Promise<string> {
  const path = resolveEngineImagePath(imagesDirectory, id);
  if (!path) throw new Error("That is not an image from the Orvlet Engine's images folder.");
  const folder = await lstat(imagesDirectory);
  const file = await lstat(path);
  if (!folder.isDirectory() || !file.isFile() || file.size > MAX_IMAGE_BYTES) {
    throw new Error("That image is not a plain file in the Orvlet Engine's images folder.");
  }
  return path;
}

export async function listEngineImageEntries(
  imagesDirectory: string,
  known: ReadonlyMap<string, Partial<EngineImageEntry>>,
): Promise<EngineImageEntry[]> {
  let names: string[];
  try {
    const folder = await lstat(imagesDirectory);
    if (!folder.isDirectory()) return [];
    names = await readdir(imagesDirectory);
  } catch {
    return [];
  }
  const entries: EngineImageEntry[] = [];
  for (const name of names.filter((candidate) => ENGINE_IMAGE_ID_PATTERN.test(candidate))) {
    const info = await lstat(join(imagesDirectory, name)).catch(() => undefined);
    if (!info?.isFile()) continue;
    entries.push({ ...known.get(name), id: name, createdAt: info.mtimeMs, bytes: info.size });
  }
  return entries.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(0, MAX_LISTED);
}

/** The dimensions in a PNG file's header (its first 24 bytes), without reading the image. */
export async function pngFileDimensions(path: string): Promise<{ width: number; height: number } | undefined> {
  const file = await open(path, "r");
  try {
    const header = new Uint8Array(24);
    const { bytesRead } = await file.read(header, 0, 24, 0);
    return bytesRead === 24 ? pngDimensions(header) : undefined;
  } finally {
    await file.close();
  }
}

/**
 * Why the saved files are not what the panel asked for (specs/orvlet-engine-images.md, "Output
 * check"): the count, the reported size, and each file's own PNG dimensions against the requested
 * size (or the source's, for an edit without a size). Undefined when they match.
 */
export function savedEngineImagesProblem(
  request: { count?: number | undefined; size?: string | undefined; sourcePng?: string | undefined },
  result: { width: number; height: number },
  saved: ReadonlyArray<{ width: number; height: number } | undefined>,
): string | undefined {
  const source = request.sourcePng ? pngDimensions(Buffer.from(request.sourcePng, "base64")) : undefined;
  const problem = engineImageOutputProblem({
    requestedCount: request.count ?? 1,
    expected: expectedEngineImageSize({ size: request.size, source }),
    reported: { width: result.width, height: result.height },
    actual: saved,
  });
  return problem ? `${describeEngineImageFailure({ code: "output_mismatch", message: problem })} The files stay in the gallery.` : undefined;
}
