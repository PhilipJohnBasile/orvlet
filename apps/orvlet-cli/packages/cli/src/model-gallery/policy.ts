// Explicit caller-selected verification policy for an OCI model gallery (specs/oci-model-gallery.md).
// Nothing is trusted by default: no built-in registry, publisher, key or catalog.
import { createHash } from "node:crypto";

export type GalleryFailureCode =
  | "policy_invalid"
  | "policy_expired"
  | "digest_mismatch"
  | "revoked"
  | "unsigned"
  | "signature_invalid"
  | "unknown_publisher"
  | "wrong_identity"
  | "wrong_subject"
  | "index_invalid"
  | "entry_invalid"
  | "registry_error"
  | "network_transient"
  | "cache_unavailable"
  | "install_refused";

export class GalleryError extends Error {
  constructor(
    readonly code: GalleryFailureCode,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "GalleryError";
  }
}

export interface GalleryPublisher {
  identity: string;
  publicKey: string;
  fingerprint: string;
}

export interface GalleryPolicy {
  version: 1;
  registry: string;
  repository: string;
  reference: string;
  modelRepositories: string[];
  publishers: GalleryPublisher[];
  revokedFingerprints: string[];
  revokedDigests: string[];
  notAfter?: string;
  plainHttpLoopback: boolean;
}

const REGISTRY = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[::1\])(?::[0-9]{1,5})?$/;
const REPOSITORY = /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
export const DIGEST = /^sha256:[a-f0-9]{64}$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const IDENTITY = /^[\x20-\x7e]{1,256}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const POLICY_KEYS = new Set([
  "version",
  "registry",
  "repository",
  "reference",
  "modelRepositories",
  "publishers",
  "revokedFingerprints",
  "revokedDigests",
  "notAfter",
  "plainHttpLoopback",
]);

/** Compact canonical JSON: sorted object keys, no whitespace. */
export function canonicalCompactJson(value: unknown): string {
  const sort = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(sort);
    if (entry && typeof entry === "object") {
      return Object.fromEntries(
        Object.keys(entry as Record<string, unknown>)
          .sort()
          .map((key) => [key, sort((entry as Record<string, unknown>)[key])]),
      );
    }
    return entry;
  };
  return JSON.stringify(sort(value));
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function publicKeyFingerprint(rawKey: Uint8Array): string {
  return sha256Hex(rawKey);
}

export function decodeBase64Strict(value: string, expectedBytes?: number): Buffer | undefined {
  if (!BASE64.test(value) || value.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) return undefined;
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) return undefined;
  return bytes;
}

function invalid(message: string): never {
  throw new GalleryError("policy_invalid", `Policy: ${message}`);
}

function stringList(value: unknown, field: string, pattern: RegExp, max: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) invalid(`${field} must be a list of at most ${max} items.`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !pattern.test(item)) invalid(`${field} has an invalid item.`);
    if (out.includes(item)) invalid(`${field} lists ${item} twice.`);
    out.push(item);
  }
  return out;
}

export function isLoopbackRegistry(registry: string): boolean {
  const host = registry.startsWith("[") ? registry.slice(0, registry.indexOf("]") + 1) : registry.split(":")[0];
  return host === "127.0.0.1" || host === "[::1]" || host === "localhost";
}

/** Parse and strictly validate a policy document. Throws GalleryError("policy_invalid"). */
export function parseGalleryPolicy(text: string): GalleryPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    invalid("not valid JSON.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("must be a JSON object.");
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!POLICY_KEYS.has(key)) invalid(`unknown field ${key}.`);
  if (record.version !== 1) invalid("version must be 1.");
  const { registry, repository, reference } = record;
  if (typeof registry !== "string" || !REGISTRY.test(registry)) invalid("registry must be host[:port].");
  if (typeof repository !== "string" || repository.length > 255 || !REPOSITORY.test(repository)) invalid("repository is not an OCI repository name.");
  if (typeof reference !== "string" || !(TAG.test(reference) || DIGEST.test(reference))) invalid("reference must be a tag or a sha256 digest.");
  const modelRepositories = stringList(record.modelRepositories, "modelRepositories", REPOSITORY, 64);
  if (modelRepositories.length === 0) invalid("modelRepositories must name at least one repository.");
  if (!Array.isArray(record.publishers) || record.publishers.length < 1 || record.publishers.length > 16) invalid("publishers must list 1 to 16 keys.");
  const publishers: GalleryPublisher[] = [];
  for (const item of record.publishers as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) invalid("each publisher must be an object.");
    const publisher = item as Record<string, unknown>;
    for (const key of Object.keys(publisher)) if (key !== "identity" && key !== "publicKey") invalid(`unknown publisher field ${key}.`);
    if (typeof publisher.identity !== "string" || !IDENTITY.test(publisher.identity)) invalid("publisher identity must be 1-256 printable ASCII characters.");
    const key = typeof publisher.publicKey === "string" ? decodeBase64Strict(publisher.publicKey, 32) : undefined;
    if (!key) invalid("publisher publicKey must be the Base64 of a 32-byte Ed25519 key.");
    const fingerprint = publicKeyFingerprint(key);
    if (publishers.some((existing) => existing.fingerprint === fingerprint)) invalid("a publisher key is listed twice.");
    publishers.push({ identity: publisher.identity, publicKey: publisher.publicKey as string, fingerprint });
  }
  const revokedFingerprints = stringList(record.revokedFingerprints, "revokedFingerprints", FINGERPRINT, 1024);
  const revokedDigests = stringList(record.revokedDigests, "revokedDigests", DIGEST, 4096);
  let notAfter: string | undefined;
  if (record.notAfter !== undefined) {
    if (typeof record.notAfter !== "string" || !ISO.test(record.notAfter) || Number.isNaN(Date.parse(record.notAfter))) invalid("notAfter must be an ISO 8601 UTC time.");
    notAfter = record.notAfter;
  }
  if (record.plainHttpLoopback !== undefined && typeof record.plainHttpLoopback !== "boolean") invalid("plainHttpLoopback must be true or false.");
  if (record.plainHttpLoopback === true && !isLoopbackRegistry(registry)) invalid("plain HTTP is allowed only for a loopback registry.");
  return {
    version: 1,
    registry,
    repository,
    reference,
    modelRepositories,
    publishers,
    revokedFingerprints,
    revokedDigests,
    ...(notAfter ? { notAfter } : {}),
    plainHttpLoopback: record.plainHttpLoopback === true,
  };
}

/** SHA-256 of the canonical policy. Any change, including a new revocation, is a new hash. */
export function galleryPolicyHash(policy: GalleryPolicy): string {
  const { publishers, ...rest } = policy;
  return sha256Hex(canonicalCompactJson({ ...rest, publishers: publishers.map(({ identity, publicKey }) => ({ identity, publicKey })) }));
}

export function assertPolicyCurrent(policy: GalleryPolicy, now: Date): void {
  if (policy.notAfter && now.getTime() > Date.parse(policy.notAfter)) {
    throw new GalleryError("policy_expired", `The policy expired at ${policy.notAfter}; nothing is verified under it.`);
  }
}

export function registryBaseUrl(policy: GalleryPolicy): string {
  return policy.plainHttpLoopback ? `http://${policy.registry}` : `https://${policy.registry}`;
}

export function isValidRepository(value: unknown): value is string {
  return typeof value === "string" && value.length <= 255 && REPOSITORY.test(value);
}
