import { createReadStream } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { withFileLock } from "@orvlet/shared/node";
import { canonicalArtifactManifestJson } from "@orvlet/shared/artifacts";
import { artifactFileMountSourcesSchema, type ArtifactFileMountSources } from "@orvlet/shared/artifact-file-mount";
import { ARTIFACT_ENCRYPTION_MARKER_FILE, artifactEncryptionMarkerSchema, DEFAULT_ARTIFACT_ENCRYPTION_MARKER } from "@orvlet/shared/artifact-encryption-policy";

export type ArtifactFileHandoffResult<T> =
  | { status: "pinned"; value: T }
  | { status: "buffer-required"; reason: "policy" | "source-layout" | "link-unavailable" };

/** Pins immutable Host object inodes. The caller owns authorization and accepted mounts.
 * Host writers must atomically replace objects, never edit their published inodes in place.
 */
export async function withArtifactFileHandoff<T>(
  raw: ArtifactFileMountSources,
  cacheRoot: string,
  publish: (staging: string, request: ArtifactFileMountSources) => Promise<T>,
  linkFile: typeof link = link,
): Promise<ArtifactFileHandoffResult<T>> {
  const request = artifactFileMountSourcesSchema.parse(raw);
  if (!isAbsolute(request.dataRoot)) throw new Error("Artifact data root must be absolute");
  const hash = createHash("sha256").update(canonicalArtifactManifestJson(request)).digest("hex");
  if (hash !== request.versionHash) throw new Error("Artifact version hash does not match its manifest");
  const dataRoot = await realpath(request.dataRoot);
  const markerPath = join(dataRoot, "v2", ARTIFACT_ENCRYPTION_MARKER_FILE);
  return withFileLock(`${markerPath}.conversion`, async () => {
    let marker;
    try { marker = artifactEncryptionMarkerSchema.parse(JSON.parse(await readFile(markerPath, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { status: "buffer-required", reason: "policy" };
      marker = DEFAULT_ARTIFACT_ENCRYPTION_MARKER;
    }
    // A missing key ID never turns an encrypted policy into permission for a plaintext snapshot.
    if (marker.mode === "encrypted" && marker.scopes.artifacts) return { status: "buffer-required", reason: "policy" };
    const objects = join(dataRoot, "artifacts", "v1", request.scopeKey, "objects");
    if (await realpath(objects) !== objects) return { status: "buffer-required", reason: "source-layout" };
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(cacheRoot, ".file-handoff-"));
    try {
      for (const file of request.files) {
        const source = join(objects, file.sha256);
        if (!(await lstat(source)).isFile() || await realpath(source) !== source) return { status: "buffer-required", reason: "source-layout" };
        const destination = join(staging, ...file.path.split("/"));
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        try { await linkFile(source, destination); }
        catch (error) {
          if (["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return { status: "buffer-required", reason: "link-unavailable" };
          throw error;
        }
        const pinned = await lstat(destination);
        if (!pinned.isFile() || pinned.size !== file.size) throw new Error("Artifact object size changed");
        const digest = createHash("sha256");
        for await (const bytes of createReadStream(destination, { highWaterMark: 64 * 1024 })) digest.update(bytes);
        if (digest.digest("hex") !== file.sha256) throw new Error("Artifact object data is damaged");
      }
      // Publication and the accepted mount transition remain inside the encryption owner's lock.
      return { status: "pinned", value: await publish(staging, request) };
    } finally { await rm(staging, { recursive: true, force: true }); }
  });
}
