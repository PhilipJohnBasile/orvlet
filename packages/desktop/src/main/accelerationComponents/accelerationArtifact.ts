/** Explicit, bounded package acquisition. */
import type { AccelerationComponentCatalogEntry, AccelerationComponentRelease } from "@orvlet/shared/acceleration-components";
import type { AccelerationArtifactFetchResult } from "./accelerationComponentContract.js";

const MAX_PAYLOAD_BYTES = 64 * 1024 ** 2;

export async function defaultFetchArtifact(
  _entry: AccelerationComponentCatalogEntry,
  release: AccelerationComponentRelease,
  signal: AbortSignal,
): Promise<AccelerationArtifactFetchResult> {
  const response = await fetch(release.artifactUrl, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) throw new Error(`Artifact download failed (HTTP ${response.status}).`);
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_PAYLOAD_BYTES) {
    throw new Error("Artifact payload exceeds the bounded download limit.");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The artifact response has no body.");
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PAYLOAD_BYTES) throw new Error("Artifact payload exceeds the bounded download limit.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { payloadBytes: Buffer.concat(chunks, size) };
}
