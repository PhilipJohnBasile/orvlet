// Minimal anonymous OCI Distribution v2 reader (specs/oci-model-gallery.md). Every request is one GET
// with a fixed timeout: no retry, no redirect, no token service and no proxy discovery.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { GalleryError, DIGEST } from "./policy.js";

export const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
export const TITLE = "org.opencontainers.image.title";
const REQUEST_TIMEOUT_MS = 30_000;
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

export interface OciDescriptor {
  mediaType: string;
  digest: string;
  size: number;
  annotations?: Record<string, string>;
}

export interface OciManifest {
  digest: string;
  bytes: Buffer;
  layers: OciDescriptor[];
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const record = current as { code?: unknown; name?: unknown; cause?: unknown };
    if (typeof record.code === "string") return record.code;
    if (record.name === "TimeoutError" || record.name === "AbortError") return "ETIMEDOUT";
    current = record.cause;
  }
  return undefined;
}

/** Map a thrown transport error to the stable failure codes. Only connection-level failures are transient. */
export function classifyTransportError(error: unknown, what: string): GalleryError {
  if (error instanceof GalleryError) return error;
  const code = errorCode(error);
  const detail = code ?? (error instanceof Error ? error.message : String(error));
  if (code && TRANSIENT_CODES.has(code)) return new GalleryError("network_transient", `${what}: network failure (${detail}).`);
  return new GalleryError("registry_error", `${what}: ${detail}.`);
}

export function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export class OciRegistryClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private async get(path: string, accept: string, what: string): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: { Accept: accept },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw classifyTransportError(error, what);
    }
    if (response.ok) return response;
    await response.body?.cancel().catch(() => undefined);
    if (TRANSIENT_STATUS.has(response.status)) throw new GalleryError("network_transient", `${what}: the registry answered HTTP ${response.status}.`);
    if (response.status === 404) throw new GalleryError("registry_error", `${what}: not found (HTTP 404).`, 404);
    throw new GalleryError("registry_error", `${what}: the registry answered HTTP ${response.status}; redirects and authentication are not followed.`, response.status);
  }

  private async readBounded(response: Response, limit: number, what: string): Promise<Buffer> {
    const declared = Number(response.headers.get("content-length") ?? "NaN");
    if (Number.isFinite(declared) && declared > limit) {
      await response.body?.cancel().catch(() => undefined);
      throw new GalleryError("digest_mismatch", `${what}: ${declared} bytes is over the ${limit}-byte limit.`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of response.body ?? []) {
        total += chunk.length;
        if (total > limit) {
          await response.body?.cancel().catch(() => undefined);
          throw new GalleryError("digest_mismatch", `${what}: more than the ${limit}-byte limit.`);
        }
        chunks.push(Buffer.from(chunk));
      }
    } catch (error) {
      throw classifyTransportError(error, what);
    }
    return Buffer.concat(chunks);
  }

  /** Fetch a manifest by tag or digest; the digest is computed from the bytes received. */
  async manifest(repository: string, reference: string, what: string): Promise<OciManifest> {
    const response = await this.get(`/v2/${repository}/manifests/${encodeURIComponent(reference)}`, OCI_MANIFEST, what);
    const bytes = await this.readBounded(response, 4 * 1024 * 1024, what);
    const digest = sha256Digest(bytes);
    if (DIGEST.test(reference) && reference !== digest) throw new GalleryError("digest_mismatch", `${what}: received ${digest}, pinned ${reference}.`);
    const header = response.headers.get("docker-content-digest");
    if (header && header !== digest) throw new GalleryError("digest_mismatch", `${what}: received ${digest}, the registry claims ${header}.`);
    return { digest, bytes, layers: parseManifestLayers(bytes, what) };
  }

  /** Fetch a small blob into memory and verify its digest and size. */
  async blob(repository: string, descriptor: OciDescriptor, limit: number, what: string): Promise<Buffer> {
    if (descriptor.size > limit) throw new GalleryError("digest_mismatch", `${what}: ${descriptor.size} bytes is over the ${limit}-byte limit.`);
    const response = await this.get(`/v2/${repository}/blobs/${descriptor.digest}`, "application/octet-stream", what);
    const bytes = await this.readBounded(response, descriptor.size, what);
    const digest = sha256Digest(bytes);
    if (bytes.length !== descriptor.size || digest !== descriptor.digest) {
      throw new GalleryError("digest_mismatch", `${what}: received ${bytes.length} bytes ${digest}, expected ${descriptor.size} bytes ${descriptor.digest}.`);
    }
    return bytes;
  }

  /** Stream a blob to a new file, hashing as it goes. The caller removes the file on failure. */
  async blobToFile(repository: string, descriptor: OciDescriptor, path: string, what: string): Promise<void> {
    const response = await this.get(`/v2/${repository}/blobs/${descriptor.digest}`, "application/octet-stream", what);
    const hash = createHash("sha256");
    const out = createWriteStream(path, { flags: "wx", mode: 0o644 });
    let total = 0;
    try {
      for await (const chunk of response.body ?? []) {
        total += chunk.length;
        if (total > descriptor.size) {
          await response.body?.cancel().catch(() => undefined);
          throw new GalleryError("digest_mismatch", `${what}: more than the declared ${descriptor.size} bytes.`);
        }
        hash.update(chunk);
        if (!out.write(chunk)) await new Promise<void>((resolveDrain) => out.once("drain", resolveDrain));
      }
    } catch (error) {
      out.destroy();
      throw classifyTransportError(error, what);
    }
    await new Promise<void>((resolveEnd, rejectEnd) => out.end((error?: Error | null) => (error ? rejectEnd(error) : resolveEnd())));
    const digest = `sha256:${hash.digest("hex")}`;
    if (total !== descriptor.size || digest !== descriptor.digest) {
      throw new GalleryError("digest_mismatch", `${what}: received ${total} bytes ${digest}, expected ${descriptor.size} bytes ${descriptor.digest}.`);
    }
  }
}

export function parseManifestLayers(bytes: Buffer, what: string): OciDescriptor[] {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new GalleryError("index_invalid", `${what}: the manifest is not JSON.`);
  }
  const manifest = raw as { schemaVersion?: unknown; mediaType?: unknown; layers?: unknown };
  if (!manifest || typeof manifest !== "object" || manifest.schemaVersion !== 2) throw new GalleryError("index_invalid", `${what}: schemaVersion must be 2.`);
  if (manifest.mediaType !== undefined && manifest.mediaType !== OCI_MANIFEST) throw new GalleryError("index_invalid", `${what}: unsupported manifest media type ${String(manifest.mediaType)}.`);
  if (!Array.isArray(manifest.layers) || manifest.layers.length < 1 || manifest.layers.length > 512) throw new GalleryError("index_invalid", `${what}: a manifest needs 1 to 512 layers.`);
  return manifest.layers.map((layer: unknown) => {
    const record = layer as Partial<OciDescriptor>;
    if (
      !record ||
      typeof record.mediaType !== "string" ||
      typeof record.digest !== "string" ||
      !DIGEST.test(record.digest) ||
      !Number.isSafeInteger(record.size) ||
      (record.size as number) < 0
    ) {
      throw new GalleryError("index_invalid", `${what}: a layer descriptor is malformed.`);
    }
    const annotations = record.annotations && typeof record.annotations === "object" ? (record.annotations as Record<string, string>) : undefined;
    return { mediaType: record.mediaType, digest: record.digest, size: record.size as number, ...(annotations ? { annotations } : {}) };
  });
}

export function singleTitledLayer(manifest: OciManifest, title: string, what: string): OciDescriptor {
  if (manifest.layers.length !== 1 || manifest.layers[0].annotations?.[TITLE] !== title) {
    throw new GalleryError("index_invalid", `${what}: expected exactly one layer titled ${title}.`);
  }
  return manifest.layers[0];
}
