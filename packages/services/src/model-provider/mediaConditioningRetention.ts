/**
 * Retains the reference assets of a conditioned generation or edit next to its manifest
 * (specs/media-conditioning-row1572.md, "Retained assets"): ordered files named by ordinal, role and
 * content hash, each checked against the hash the request declared, and a manifest that is written
 * last so a directory with a manifest is always complete.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { MediaConditioningManifest } from "@orvlet/shared/media-conditioning";

const EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
};

export interface RetainedConditioning {
  readonly directory: string;
  readonly manifestPath: string;
  readonly files: readonly string[];
}

/**
 * `bytesFor` returns the bytes of an asset by its `assetId`. A missing asset or one whose SHA-256
 * differs from the manifest is an error and nothing is left half-written under the manifest name.
 */
export async function retainMediaConditioning(
  directory: string,
  manifest: MediaConditioningManifest,
  bytesFor: (assetId: string) => Uint8Array | undefined,
): Promise<RetainedConditioning> {
  await mkdir(directory, { recursive: true });
  const files: string[] = [];
  const entries = [];
  for (const entry of manifest.assets) {
    if (!entry.asset) {
      entries.push(entry);
      continue;
    }
    const bytes = bytesFor(entry.asset.assetId);
    if (!bytes) throw new Error(`Conditioning asset ${entry.asset.assetId} was not supplied.`);
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== entry.asset.sha256 || bytes.byteLength !== entry.asset.bytes) {
      throw new Error(`Conditioning asset ${entry.asset.assetId} does not match its declared hash and size.`);
    }
    const name = `${String(entry.ordinal).padStart(2, "0")}-${entry.role}-${sha.slice(0, 12)}.${EXTENSION[entry.asset.mediaType] ?? "bin"}`;
    await writeFile(join(directory, name), bytes, { flag: "wx" }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      if (createHash("sha256").update(await readFile(join(directory, name))).digest("hex") !== sha) throw error;
    });
    files.push(name);
    entries.push({ ...entry, file: name });
  }
  const manifestPath = join(directory, "manifest.json");
  const temp = `${manifestPath}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify({ ...manifest, assets: entries }, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, manifestPath);
  return { directory, manifestPath, files };
}

/** Reads a retained directory back and verifies every file against its manifest hash. */
export async function verifyRetainedMediaConditioning(directory: string): Promise<MediaConditioningManifest> {
  let manifest: MediaConditioningManifest & { assets: ({ file?: string } & MediaConditioningManifest["assets"][number])[] };
  try {
    manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  } catch (error) {
    throw new Error(`The retained manifest cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!manifest || !Array.isArray(manifest.assets)) throw new Error("The retained manifest has no asset list.");
  for (const entry of manifest.assets) {
    if (!entry.asset) continue;
    if (!entry.file) throw new Error(`Retained asset ${entry.ordinal} has no file.`);
    // A file name only: a manifest edited to point elsewhere (../outside.bin) is refused, never read.
    if (typeof entry.file !== "string" || basename(entry.file) !== entry.file || entry.file.startsWith(".")) {
      throw new Error(`Retained asset ${entry.ordinal} names a file outside the retained folder.`);
    }
    const sha = createHash("sha256").update(await readFile(join(directory, entry.file))).digest("hex");
    if (sha !== entry.asset.sha256) throw new Error(`Retained asset ${entry.file} no longer matches its manifest hash.`);
  }
  return manifest;
}
