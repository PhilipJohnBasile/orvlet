import { LIVE_ARTIFACT_LIMITS } from "@orvlet/shared/live-artifacts";

/**
 * Validation of a page's `downloads.save` request (specs/live-artifacts.md, "Save generated
 * files"). Pure: it checks the file name and decodes the content; the system save dialog is a port
 * of the bridge, so the user always chooses where the file goes.
 */

export type LiveArtifactDownloadOutcome = "saved" | "cancelled" | "stale" | "failed";

export type ParsedLiveArtifactDownload =
  | { ok: true; name: string; mimeType: string; bytes: Uint8Array }
  | { ok: false; message: string };

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export function isSafeDownloadFileName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= LIVE_ARTIFACT_LIMITS.downloadFilenameMaxChars &&
    ![...name].some((character) => character === "/" || character === "\\" || character.charCodeAt(0) < 0x20) &&
    name !== "." &&
    name !== ".." &&
    name.trim() === name
  );
}

export function parseLiveArtifactDownload(params: Record<string, unknown>): ParsedLiveArtifactDownload {
  const allowed = new Set(["filename", "mimeType", "text", "base64"]);
  if (Object.keys(params).some((key) => !allowed.has(key))) return { ok: false, message: "downloads.save has unknown fields" };
  if (!isSafeDownloadFileName(params.filename)) {
    return { ok: false, message: "filename must be a plain file name of at most 120 characters" };
  }
  const mimeType = params.mimeType === undefined ? "application/octet-stream" : params.mimeType;
  if (typeof mimeType !== "string" || mimeType.length > 128 || !/^[\w.+-]+\/[\w.+-]+$/u.test(mimeType)) {
    return { ok: false, message: "mimeType must look like type/subtype" };
  }
  const hasText = params.text !== undefined;
  const hasBase64 = params.base64 !== undefined;
  if (hasText === hasBase64) return { ok: false, message: "Send exactly one of text or base64" };
  let bytes: Uint8Array;
  if (hasText) {
    if (typeof params.text !== "string") return { ok: false, message: "text must be a string" };
    if (params.text.length > LIVE_ARTIFACT_LIMITS.downloadMaxBytes) return tooLarge();
    bytes = new TextEncoder().encode(params.text);
  } else {
    const encoded = params.base64;
    if (typeof encoded !== "string" || encoded.length % 4 !== 0 || !BASE64_PATTERN.test(encoded)) {
      return { ok: false, message: "base64 must be valid base64" };
    }
    if ((encoded.length / 4) * 3 > LIVE_ARTIFACT_LIMITS.downloadMaxBytes + 2) return tooLarge();
    bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  }
  if (bytes.byteLength === 0) return { ok: false, message: "The file is empty" };
  if (bytes.byteLength > LIVE_ARTIFACT_LIMITS.downloadMaxBytes) return tooLarge();
  return { ok: true, name: params.filename, mimeType, bytes };
}

function tooLarge(): ParsedLiveArtifactDownload {
  return { ok: false, message: `The file is larger than ${LIVE_ARTIFACT_LIMITS.downloadMaxBytes / (1024 * 1024)} MiB` };
}
