import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { ARTIFACT_TEMP_INFIX } from "../encryptedStorage/artifactEnvelope.js";

/** `index.json` of one task's artifacts (specs/artifacts.md), validated on every read. */

const versionEntrySchema = z
  .object({
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    createdAt: z.number(),
    source: z.enum(["capture", "restore"]),
    entryBytes: z.number().int().nonnegative(),
    fileCount: z.number().int().positive(),
  })
  .strict();

const cdnCandidateSchema = z
  .object({
    url: z.string(),
    host: z.string(),
    integrity: z.string(),
    kind: z.enum(["script", "stylesheet"]),
  })
  .strict();

const artifactEntrySchema = z
  .object({
    path: z.string().min(1),
    kind: z.enum(["html", "svg", "markdown", "mermaid", "image"]),
    title: z.string(),
    starred: z.boolean(),
    createdAt: z.number(),
    updatedAt: z.number(),
    versions: z.array(versionEntrySchema).min(1),
    hasThumbnail: z.boolean(),
    approvedCdnUrls: z.array(z.string()),
    cdnCandidates: z.array(cdnCandidateSchema),
  })
  .strict();

export const artifactIndexSchema = z
  .object({
    version: z.literal(1),
    artifacts: z.record(z.string().regex(/^[a-f0-9]{24}$/), artifactEntrySchema),
  })
  .strict();

export type ArtifactIndex = z.infer<typeof artifactIndexSchema>;
export type ArtifactIndexEntry = z.infer<typeof artifactEntrySchema>;
export type ArtifactIndexVersion = z.infer<typeof versionEntrySchema>;

export const artifactManifestSchema = z
  .object({
    v: z.literal(1),
    entry: z.string(),
    files: z
      .array(
        z
          .object({
            path: z.string(),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            size: z.number().int().nonnegative(),
            mediaType: z.string(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type ArtifactManifest = z.infer<typeof artifactManifestSchema>;

/** Plaintext of stored bytes (the store's scoped cipher); a locked file throws and is never set aside. */
export type StoredBytesDecoder = (stored: Buffer) => Promise<Buffer>;
/** The bytes to store for plaintext (sealed or escaped by the store's scoped cipher). */
export type StoredBytesEncoder = (plaintext: Buffer) => Promise<Buffer>;

/**
 * Reads the index. A missing file is empty; a file that cannot be parsed is set aside as
 * `index.json.corrupt-<time>` so it is never overwritten silently, and an empty index is used. A
 * file that cannot be opened (encrypted without its key, wrong key) fails before parsing: it is
 * reported, never set aside or replaced (specs/encrypted-storage.md, "Artifact and review encryption").
 */
export async function readArtifactIndex(
  path: string,
  onCorrupt: (message: string) => void,
  decode: StoredBytesDecoder,
): Promise<ArtifactIndex> {
  let stored: Buffer;
  try {
    stored = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, artifacts: {} };
    throw error;
  }
  const text = (await decode(stored)).toString("utf8");
  try {
    return artifactIndexSchema.parse(JSON.parse(text));
  } catch (error) {
    const aside = `${path}.corrupt-${Date.now()}`;
    await rename(path, aside);
    onCorrupt(
      `Artifact index was unreadable and was moved to ${aside}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { version: 1, artifacts: {} };
  }
}

/**
 * Writes `bytes` to a temporary sibling (mode 0600), flushes it and renames it over `path`, so the
 * file is always complete in one form. The temporary file holds exactly the stored bytes: sealed
 * when the file is stored sealed, never its plaintext. Published object inodes must never be
 * edited in place: Main may hold an immutable-inode lifetime pin (specs/artifacts.md).
 */
export async function writeBytesAtomically(path: string, bytes: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}${ARTIFACT_TEMP_INFIX}${process.pid}-${randomUUID()}`;
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function writeJsonAtomically(
  path: string,
  value: unknown,
  encode?: StoredBytesEncoder,
): Promise<void> {
  const plaintext = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  await writeBytesAtomically(path, encode ? await encode(plaintext) : plaintext);
}
