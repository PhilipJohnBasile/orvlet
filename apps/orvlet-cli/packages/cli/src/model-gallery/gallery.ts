// Verified OCI gallery fetch with a policy-bound last-good cache (specs/oci-model-gallery.md).
// Only a transient network failure may reuse the cache, and the cache is verified again under the
// same, still-valid policy before use.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OciRegistryClient, parseManifestLayers, sha256Digest, singleTitledLayer, type FetchLike, type OciManifest } from "./oci-client.js";
import { assertPolicyCurrent, DIGEST, GalleryError, galleryPolicyHash, isValidRepository, registryBaseUrl, type GalleryPolicy } from "./policy.js";
import { verifyGallerySignature, type VerifiedGallerySignature } from "./signature.js";

export const INDEX_TITLE = "orvlet-gallery-index.json";
export const SIGNATURE_TITLE = "orvlet-gallery-signature.json";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}){1,2}$/;
const INDEX_KEYS = new Set(["version", "entries"]);
const ENTRY_KEYS = new Set(["name", "description", "format", "repository", "manifestDigest"]);

export interface GalleryEntry {
  name: string;
  description?: string;
  format: "gguf" | "mlx";
  repository: string;
  manifestDigest: string;
}

export interface VerifiedGallery {
  source: "registry" | "last-good-cache";
  policySha256: string;
  manifestDigest: string;
  publisher: { identity: string; fingerprint: string };
  issuedAt: string;
  entries: GalleryEntry[];
  verifiedAt: string;
  cachedAt?: string;
  transientError?: string;
}

interface CacheRecord {
  version: 1;
  policySha256: string;
  manifestDigest: string;
  manifest: string;
  signature: string;
  index: string;
  cachedAt: string;
}

export function signatureTag(manifestDigest: string): string {
  return `sha256-${manifestDigest.slice("sha256:".length)}.orvlet-sig`;
}

function parseIndex(bytes: Buffer, policy: GalleryPolicy): GalleryEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new GalleryError("index_invalid", "The gallery index is not JSON.");
  }
  const index = raw as Record<string, unknown>;
  if (!index || typeof index !== "object" || Array.isArray(index) || Object.keys(index).some((key) => !INDEX_KEYS.has(key)) || index.version !== 1) {
    throw new GalleryError("index_invalid", "The gallery index must be {version: 1, entries}.");
  }
  if (!Array.isArray(index.entries) || index.entries.length < 1 || index.entries.length > 1024) throw new GalleryError("index_invalid", "The gallery index needs 1 to 1024 entries.");
  const entries: GalleryEntry[] = [];
  for (const item of index.entries as unknown[]) {
    const entry = item as Record<string, unknown>;
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).some((key) => !ENTRY_KEYS.has(key))) throw new GalleryError("index_invalid", "A gallery entry has unknown fields.");
    const { name, description, format, repository, manifestDigest } = entry;
    if (typeof name !== "string" || !NAME.test(name) || name.split("/").some((part) => part === "." || part === "..")) throw new GalleryError("index_invalid", `Entry name ${JSON.stringify(name)} is not publisher/model[/variant].`);
    if (entries.some((existing) => existing.name.toLowerCase() === name.toLowerCase())) throw new GalleryError("index_invalid", `Entry ${name} is listed twice.`);
    if (description !== undefined && (typeof description !== "string" || description.length > 1024)) throw new GalleryError("index_invalid", `Entry ${name} has an invalid description.`);
    if (format !== "gguf" && format !== "mlx") throw new GalleryError("index_invalid", `Entry ${name} has an unsupported format.`);
    if (!isValidRepository(repository) || !policy.modelRepositories.includes(repository)) throw new GalleryError("index_invalid", `Entry ${name} names repository ${String(repository)}, which the policy does not allow.`);
    if (typeof manifestDigest !== "string" || !DIGEST.test(manifestDigest)) throw new GalleryError("index_invalid", `Entry ${name} has no sha256 manifest digest.`);
    entries.push({ name, ...(typeof description === "string" ? { description } : {}), format, repository, manifestDigest });
  }
  return entries;
}

function accept(policy: GalleryPolicy, manifest: OciManifest, signatureBytes: Buffer, indexBytes: Buffer): { signature: VerifiedGallerySignature; entries: GalleryEntry[] } {
  if (policy.revokedDigests.includes(manifest.digest)) throw new GalleryError("revoked", `Gallery manifest ${manifest.digest} is revoked by the policy.`);
  const signature = verifyGallerySignature(signatureBytes, policy, manifest.digest);
  const descriptor = singleTitledLayer(manifest, INDEX_TITLE, "Gallery manifest");
  if (sha256Digest(indexBytes) !== descriptor.digest || indexBytes.length !== descriptor.size) throw new GalleryError("digest_mismatch", "The gallery index does not match its descriptor.");
  return { signature, entries: parseIndex(indexBytes, policy) };
}

async function fetchLive(policy: GalleryPolicy, client: OciRegistryClient): Promise<{ manifest: OciManifest; signatureBytes: Buffer; indexBytes: Buffer }> {
  const manifest = await client.manifest(policy.repository, policy.reference, "Gallery manifest");
  if (policy.revokedDigests.includes(manifest.digest)) throw new GalleryError("revoked", `Gallery manifest ${manifest.digest} is revoked by the policy.`);
  const indexDescriptor = singleTitledLayer(manifest, INDEX_TITLE, "Gallery manifest");
  let signatureManifest: OciManifest;
  try {
    signatureManifest = await client.manifest(policy.repository, signatureTag(manifest.digest), "Gallery signature");
  } catch (error) {
    if (error instanceof GalleryError && error.httpStatus === 404) throw new GalleryError("unsigned", `Gallery ${manifest.digest} has no ${signatureTag(manifest.digest)} signature.`);
    throw error;
  }
  const signatureDescriptor = singleTitledLayer(signatureManifest, SIGNATURE_TITLE, "Gallery signature");
  const signatureBytes = await client.blob(policy.repository, signatureDescriptor, 256 * 1024, "Gallery signature");
  // The signature is checked before the index is fetched, so an unsigned or forged gallery is refused first.
  verifyGallerySignature(signatureBytes, policy, manifest.digest);
  const indexBytes = await client.blob(policy.repository, indexDescriptor, 4 * 1024 * 1024, "Gallery index");
  return { manifest, signatureBytes, indexBytes };
}

export function defaultGalleryCacheRoot(env: NodeJS.ProcessEnv, home: string): string {
  return join(env.ORVLET_STORAGE_DIR?.trim() || join(home, ".orvlet"), "model-gallery-cache");
}

function cacheFile(cacheRoot: string, policySha256: string): string {
  return join(cacheRoot, policySha256, "last-good.json");
}

async function writeCache(cacheRoot: string, record: CacheRecord): Promise<void> {
  const file = cacheFile(cacheRoot, record.policySha256);
  await mkdir(join(cacheRoot, record.policySha256), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temp, file);
}

async function readCache(cacheRoot: string, policySha256: string): Promise<CacheRecord | undefined> {
  let text: string;
  try {
    text = await readFile(cacheFile(cacheRoot, policySha256), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const record = JSON.parse(text) as CacheRecord;
  if (record?.version !== 1 || record.policySha256 !== policySha256 || typeof record.manifest !== "string" || typeof record.signature !== "string" || typeof record.index !== "string") {
    throw new GalleryError("cache_unavailable", "The last-good cache record is malformed.");
  }
  return record;
}

export interface FetchGalleryOptions {
  cacheRoot: string;
  now?: () => Date;
  fetchImpl?: FetchLike;
}

function result(policySha256: string, manifestDigest: string, verified: ReturnType<typeof accept>, now: Date): VerifiedGallery {
  return {
    source: "registry",
    policySha256,
    manifestDigest,
    publisher: { identity: verified.signature.publisher.identity, fingerprint: verified.signature.publisher.fingerprint },
    issuedAt: verified.signature.payload.issuedAt,
    entries: verified.entries,
    verifiedAt: now.toISOString(),
  };
}

async function fromCache(policy: GalleryPolicy, policySha256: string, cacheRoot: string, transient: GalleryError, now: Date): Promise<VerifiedGallery> {
  let record: CacheRecord | undefined;
  try {
    record = await readCache(cacheRoot, policySha256);
  } catch (error) {
    throw new GalleryError("cache_unavailable", `${transient.message} The last-good cache could not be read (${error instanceof Error ? error.message : String(error)}).`);
  }
  if (!record) throw new GalleryError("network_transient", `${transient.message} There is no last-good gallery for this policy.`);
  if (DIGEST.test(policy.reference) && record.manifestDigest !== policy.reference) {
    throw new GalleryError("network_transient", `${transient.message} The last-good gallery ${record.manifestDigest} is not the pinned ${policy.reference}.`);
  }
  const manifestBytes = Buffer.from(record.manifest, "base64");
  const manifestDigest = sha256Digest(manifestBytes);
  if (manifestDigest !== record.manifestDigest) throw new GalleryError("digest_mismatch", "The last-good cache manifest does not match its recorded digest; it is not used.");
  const manifest: OciManifest = { digest: manifestDigest, bytes: manifestBytes, layers: parseManifestLayers(manifestBytes, "Cached gallery manifest") };
  const verified = accept(policy, manifest, Buffer.from(record.signature, "base64"), Buffer.from(record.index, "base64"));
  return { ...result(policySha256, manifestDigest, verified, now), source: "last-good-cache", cachedAt: record.cachedAt, transientError: transient.message };
}

/**
 * Fetch and verify the gallery the policy names. Verification failures are thrown as is and never
 * fall back; only `network_transient` may reuse the last-good cache for this exact policy.
 */
export async function fetchVerifiedGallery(policy: GalleryPolicy, options: FetchGalleryOptions): Promise<VerifiedGallery> {
  const now = (options.now ?? (() => new Date()))();
  assertPolicyCurrent(policy, now);
  const policySha256 = galleryPolicyHash(policy);
  const client = new OciRegistryClient(registryBaseUrl(policy), options.fetchImpl);
  let live: Awaited<ReturnType<typeof fetchLive>>;
  try {
    live = await fetchLive(policy, client);
  } catch (error) {
    if (error instanceof GalleryError && error.code === "network_transient") return await fromCache(policy, policySha256, options.cacheRoot, error, now);
    throw error;
  }
  const verified = accept(policy, live.manifest, live.signatureBytes, live.indexBytes);
  await writeCache(options.cacheRoot, {
    version: 1,
    policySha256,
    manifestDigest: live.manifest.digest,
    manifest: live.manifest.bytes.toString("base64"),
    signature: live.signatureBytes.toString("base64"),
    index: live.indexBytes.toString("base64"),
    cachedAt: now.toISOString(),
  });
  return result(policySha256, live.manifest.digest, verified, now);
}
