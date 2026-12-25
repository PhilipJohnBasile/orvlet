// Ed25519 gallery signature envelope (specs/oci-model-gallery.md). The payload binds the publisher
// identity to one registry, one repository and one gallery manifest digest.
import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { canonicalCompactJson, decodeBase64Strict, DIGEST, GalleryError, publicKeyFingerprint, type GalleryPolicy, type GalleryPublisher } from "./policy.js";

const DOMAIN = Buffer.from("orvlet.oci-gallery.v1\n", "utf8");
const PAYLOAD_TYPE = "orvlet.oci-gallery-signature";
const ENVELOPE_KEYS = ["algorithm", "payload", "publicKey", "signature", "version"];
const PAYLOAD_KEYS = ["identity", "issuedAt", "manifestDigest", "registry", "repository", "type", "version"];

export interface GallerySignaturePayload {
  version: 1;
  type: typeof PAYLOAD_TYPE;
  identity: string;
  registry: string;
  repository: string;
  manifestDigest: string;
  issuedAt: string;
}

export interface VerifiedGallerySignature {
  publisher: GalleryPublisher;
  payload: GallerySignaturePayload;
}

function sameKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function rawPublicKey(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" });
  if (jwk.crv !== "Ed25519" || typeof jwk.x !== "string") throw new GalleryError("signature_invalid", "The key is not an Ed25519 key.");
  return Buffer.from(jwk.x, "base64url");
}

function publicKeyFromRaw(raw: Buffer): KeyObject {
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
}

/** Publisher step: sign a payload with a PKCS#8 Ed25519 private key and return the envelope text. */
export function signGalleryManifest(privateKeyPem: string, fields: Omit<GallerySignaturePayload, "version" | "type">): string {
  if (!DIGEST.test(fields.manifestDigest)) throw new GalleryError("signature_invalid", "manifestDigest must be a sha256 digest.");
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== "ed25519") throw new GalleryError("signature_invalid", "The private key is not an Ed25519 key.");
  const payload = Buffer.from(canonicalCompactJson({ version: 1, type: PAYLOAD_TYPE, ...fields }), "utf8");
  const signature = sign(null, Buffer.concat([DOMAIN, payload]), privateKey);
  const publicKey = rawPublicKey(createPublicKey(privateKey));
  return `${canonicalCompactJson({ version: 1, algorithm: "Ed25519", publicKey: publicKey.toString("base64"), signature: signature.toString("base64"), payload: payload.toString("base64") })}\n`;
}

export function fingerprintOfPrivateKey(privateKeyPem: string): string {
  return publicKeyFingerprint(rawPublicKey(createPublicKey(createPrivateKey(privateKeyPem))));
}

/**
 * Verify an envelope against the policy and the gallery digest that was actually received.
 * Order: parse, known publisher, not revoked, Ed25519, then subject and identity binding.
 */
export function verifyGallerySignature(envelopeBytes: Buffer, policy: GalleryPolicy, manifestDigest: string): VerifiedGallerySignature {
  let envelope: Record<string, unknown>;
  try {
    envelope = JSON.parse(envelopeBytes.toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new GalleryError("signature_invalid", "The signature envelope is not JSON.");
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) || !sameKeys(envelope, ENVELOPE_KEYS)) {
    throw new GalleryError("signature_invalid", "The signature envelope has missing or extra fields.");
  }
  if (envelope.version !== 1 || envelope.algorithm !== "Ed25519") throw new GalleryError("signature_invalid", "Only version 1 Ed25519 envelopes are accepted.");
  const rawKey = typeof envelope.publicKey === "string" ? decodeBase64Strict(envelope.publicKey, 32) : undefined;
  const signature = typeof envelope.signature === "string" ? decodeBase64Strict(envelope.signature, 64) : undefined;
  const payloadBytes = typeof envelope.payload === "string" ? decodeBase64Strict(envelope.payload) : undefined;
  if (!rawKey || !signature || !payloadBytes) throw new GalleryError("signature_invalid", "The envelope key, signature or payload is not valid Base64 of the right length.");
  const fingerprint = publicKeyFingerprint(rawKey);
  if (policy.revokedFingerprints.includes(fingerprint)) throw new GalleryError("revoked", `Publisher key ${fingerprint} is revoked by the policy.`);
  const publisher = policy.publishers.find((candidate) => candidate.fingerprint === fingerprint);
  if (!publisher) throw new GalleryError("unknown_publisher", `Publisher key ${fingerprint} is not in the policy.`);
  if (!verify(null, Buffer.concat([DOMAIN, payloadBytes]), publicKeyFromRaw(rawKey), signature)) {
    throw new GalleryError("signature_invalid", "The Ed25519 signature does not verify.");
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(payloadBytes.toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new GalleryError("signature_invalid", "The signed payload is not JSON.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !sameKeys(payload, PAYLOAD_KEYS) || canonicalCompactJson(payload) !== payloadBytes.toString("utf8")) {
    throw new GalleryError("signature_invalid", "The signed payload is not canonical or has missing or extra fields.");
  }
  if (payload.version !== 1 || payload.type !== PAYLOAD_TYPE || typeof payload.issuedAt !== "string" || Number.isNaN(Date.parse(payload.issuedAt))) {
    throw new GalleryError("signature_invalid", "The signed payload has the wrong version, type or time.");
  }
  if (payload.identity !== publisher.identity) {
    throw new GalleryError("wrong_identity", `The signature names identity ${JSON.stringify(payload.identity)}; the policy expects ${JSON.stringify(publisher.identity)} for key ${fingerprint}.`);
  }
  if (payload.registry !== policy.registry || payload.repository !== policy.repository) {
    throw new GalleryError("wrong_subject", `The signature is for ${String(payload.registry)}/${String(payload.repository)}, not ${policy.registry}/${policy.repository}.`);
  }
  if (payload.manifestDigest !== manifestDigest) {
    throw new GalleryError("wrong_subject", `The signature is for ${String(payload.manifestDigest)}, not the received gallery ${manifestDigest}.`);
  }
  return { publisher, payload: payload as unknown as GallerySignaturePayload };
}
