import { artifactFileTicketSchema } from "@orvlet/shared/artifact-file-mount";
import { ARTIFACT_LIMITS, isSafeArtifactRelativePath, SHA256_HEX_PATTERN } from "@orvlet/shared/artifacts";
import { decodeBase64 } from "./artifactBytes.js";

export interface LoadedArtifactVersion {
  artifactId: string;
  versionHash: string;
  entry: string;
  encryptedAtRest?: boolean;
  fileTicket?: string;
  files: Array<{ path: string; mediaType: string; data: Uint8Array }>;
}

/** Normalize the one response; older Hosts may return their legacy object to the optional encoding request. */
export function artifactVersionBytes(reply: unknown): LoadedArtifactVersion {
  const binary = Array.isArray(reply);
  if (binary && reply.length !== 2) throw new Error("Invalid binary artifact version");
  const metadata = binary ? reply[0] : reply;
  if (!metadata || typeof metadata !== "object" || !("artifactId" in metadata) || typeof metadata.artifactId !== "string"
    || !("versionHash" in metadata) || typeof metadata.versionHash !== "string" || !SHA256_HEX_PATTERN.test(metadata.versionHash)
    || !("entry" in metadata) || typeof metadata.entry !== "string" || !isSafeArtifactRelativePath(metadata.entry)
    || ("encryptedAtRest" in metadata && metadata.encryptedAtRest !== undefined && typeof metadata.encryptedAtRest !== "boolean")) {
    throw new Error("Invalid artifact version metadata");
  }
  const fileTicket = "fileTicket" in metadata ? artifactFileTicketSchema.parse(metadata.fileTicket) : undefined;
  if (fileTicket && (!binary || metadata.encryptedAtRest !== false)) throw new Error("Invalid artifact file ticket");
  const rows = binary ? reply[1] : "files" in metadata ? metadata.files : null;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > ARTIFACT_LIMITS.maxAssets + 1) throw new Error("Invalid artifact version files");
  let total = 0;
  const paths = new Set<string>();
  const files = rows.map((row: unknown) => {
    const path = binary && Array.isArray(row) ? row[0] : row && typeof row === "object" && "path" in row ? row.path : null;
    const mediaType = binary && Array.isArray(row) ? row[1] : row && typeof row === "object" && "mediaType" in row ? row.mediaType : null;
    if (typeof path !== "string" || !isSafeArtifactRelativePath(path) || paths.has(path) || typeof mediaType !== "string" || mediaType.length > 256) throw new Error("Invalid artifact version file");
    paths.add(path);
    let data: Uint8Array;
    if (binary) {
      if (!Array.isArray(row) || row.length !== 3 || !(row[2] instanceof Uint8Array)) throw new Error("Invalid artifact version bytes");
      data = row[2];
    } else {
      if (!row || typeof row !== "object" || !("dataBase64" in row) || typeof row.dataBase64 !== "string"
        || row.dataBase64.length > Math.ceil(ARTIFACT_LIMITS.versionMaxBytes / 3) * 4) throw new Error("Invalid legacy artifact version bytes");
      data = decodeBase64(row.dataBase64);
    }
    if (path === metadata.entry && data.byteLength > ARTIFACT_LIMITS.entryMaxBytes) throw new Error("Artifact entry is too large");
    total += data.byteLength;
    if (total > ARTIFACT_LIMITS.versionMaxBytes) throw new Error("Artifact version is too large");
    return { path, mediaType, data };
  });
  if (!paths.has(metadata.entry)) throw new Error("Artifact version entry is missing");
  return { artifactId: metadata.artifactId, versionHash: metadata.versionHash, entry: metadata.entry, files, ...(fileTicket ? { fileTicket } : {}),
    ...("encryptedAtRest" in metadata && typeof metadata.encryptedAtRest === "boolean" ? { encryptedAtRest: metadata.encryptedAtRest } : {}) };
}

/** The existing full-screen image viewer takes a data URL; encode only that local image. */
export function artifactImageDataUrl(mediaType: string, bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 32_768) parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 32_768)));
  return `data:${mediaType};base64,${btoa(parts.join(""))}`;
}
