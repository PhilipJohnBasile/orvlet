/**
 * Strict 8-state Ed25519 verifier receipts (specs/claim-capsules-and-verifier-receipts.md).
 * Node built-ins only (`node:crypto`): deterministic canonicalization, domain-separated Ed25519
 * signatures, and fail-closed promotion policy evaluation.
 */
import { createHash, createPrivateKey, createPublicKey, sign, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { canonicalizeRawPythonJson, extractRawJsonSubtree } from "./python-raw-json.js";
import {
  WISP_VERIFIER_AUDIT_SCHEMA_VERSION,
  canonicalizePythonJson,
  isWispVerifierAuditReceiptCandidate,
  verifyWispVerifierAuditReceipt,
  verifyWispVerifierAuditReceiptJson,
  wispVerifierAuditReceiptSchema,
  wispVerifierAuditSignatureSchema,
  type WispVerifierAuditPolicy,
  type WispVerifierAuditReceipt,
  type WispVerifierAuditSignature,
} from "./wisp-verifier-audit-receipt.js";

export {
  WISP_VERIFIER_AUDIT_SCHEMA_VERSION,
  canonicalizePythonJson,
  canonicalizeRawPythonJson,
  extractRawJsonSubtree,
  verifyWispVerifierAuditReceipt,
  verifyWispVerifierAuditReceiptJson,
  wispVerifierAuditReceiptSchema,
  wispVerifierAuditSignatureSchema,
  type WispVerifierAuditPolicy,
  type WispVerifierAuditReceipt,
  type WispVerifierAuditSignature,
};

export const VERIFIER_RECEIPT_VERSION = 1 as const;
export const VERIFIER_RECEIPT_SIGNING_DOMAIN = "orvlet.verifier-receipt.v1\n";

export const VERIFIER_VERDICTS = [
  "PASS",
  "COMPILE_FAIL",
  "RUNTIME_ASSERT_FAIL",
  "RUNTIME_CRASH",
  "TIMEOUT",
  "NO_TESTS",
  "REWARD_HACK_REJECT",
  "INFRA_ERROR",
] as const;
export type VerifierVerdict = (typeof VERIFIER_VERDICTS)[number];

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]00:00)$/u;
const MISSING_TOOLCHAIN_VALUE = /^(?:missing|none|unknown|unavailable|not[\s_-]?installed|n\/a)$/iu;
const BASE64_STRICT = /^[A-Za-z0-9+/]+={0,2}$/u;

const VERDICT_FAIL_REASON: Record<Exclude<VerifierVerdict, "PASS">, string> = {
  COMPILE_FAIL: "verdict_compile_fail",
  RUNTIME_ASSERT_FAIL: "verdict_runtime_assert_fail",
  RUNTIME_CRASH: "verdict_runtime_crash",
  TIMEOUT: "verdict_timeout",
  NO_TESTS: "verdict_no_tests",
  REWARD_HACK_REJECT: "verdict_reward_hack_reject",
  INFRA_ERROR: "verdict_infra_error",
};

function isValidIsoUtc(value: string): boolean {
  if (!ISO_UTC.test(value)) return false;
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch)) return false;
  const datePart = value.slice(0, 10);
  const parsed = new Date(epoch);
  return parsed.toISOString().slice(0, 10) === datePart;
}

export const verifierVerdictSchema = z.enum(VERIFIER_VERDICTS);

export const verifierReceiptSchema = z
  .object({
    version: z.literal(VERIFIER_RECEIPT_VERSION),
    command: z.string().trim().min(1).max(8192),
    toolchainVersions: z.record(z.string().trim().min(1).max(128), z.string().max(256)),
    exitCode: z.number().int(),
    executedAssertions: z.number().int().nonnegative(),
    verdict: verifierVerdictSchema,
    stdoutSha256: z.string().regex(SHA256_HEX),
    verifierRevisionSha256: z.string().regex(SHA256_HEX),
    sandboxProfileSha256: z.string().regex(SHA256_HEX).optional(),
    runCount: z.number().int().min(1),
    unanimous: z.boolean(),
    recordedAt: z.string().refine(isValidIsoUtc, "recordedAt must be a valid ISO-8601 UTC timestamp"),
    candidateRevision: z.string().trim().min(1).max(256),
  })
  .strict();

export type VerifierReceipt = z.infer<typeof verifierReceiptSchema>;

export const verifierReceiptSignatureSchema = z
  .object({
    algorithm: z.literal("Ed25519"),
    publicKey: z.string().min(1).max(256),
    signature: z.string().min(1).max(256),
    fingerprint: z.string().regex(SHA256_HEX).optional(),
  })
  .strict();

export type VerifierReceiptSignature = z.infer<typeof verifierReceiptSignatureSchema>;

export const signedVerifierReceiptSchema = z
  .object({
    receipt: verifierReceiptSchema,
    signature: verifierReceiptSignatureSchema,
  })
  .strict();

export type SignedVerifierReceipt = z.infer<typeof signedVerifierReceiptSchema>;

export interface VerifierReceiptPolicy {
  readonly minRunCount?: number;
  readonly expectedVerifierRevisionSha256?: string;
  readonly expectedCandidateRevision?: string;
  readonly expectedSandboxProfileSha256?: string;
  readonly requiredToolchains?: readonly string[];
  readonly requireSignature?: boolean;
  readonly trustedPublicKeys?: readonly string[];
  readonly rawReceiptJson?: string;
}

export type VerifierReceiptResolution = "PASS" | "FAIL" | "incomplete";

export interface VerifierReceiptEvaluation {
  readonly status: VerifierReceiptResolution;
  readonly passed: boolean;
  readonly verdict: VerifierVerdict | null;
  readonly signatureVerified: boolean;
  readonly publicKeyFingerprint?: string;
  readonly reasons: readonly string[];
}

const DOMAIN_BUFFER = Buffer.from(VERIFIER_RECEIPT_SIGNING_DOMAIN, "utf8");

function canonicalCompactJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalCompactJson(entry === undefined ? null : entry)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalCompactJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Deterministic canonical JSON of a verifier receipt payload (recursively sorted keys, compact). */
export function canonicalizeVerifierReceipt(receipt: VerifierReceipt): string {
  return canonicalCompactJson(receipt);
}

function decodeBase64Strict(text: string, expectedBytes?: number): Buffer | null {
  if (!text || text.length % 4 !== 0 || !BASE64_STRICT.test(text)) return null;
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) return null;
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) return null;
  return bytes;
}

function rawEd25519PublicKeyFromKeyObject(key: KeyObject): Buffer {
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Expected an Ed25519 key.");
  }
  const jwk = key.export({ format: "jwk" });
  if (jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
    throw new Error("Unable to extract raw Ed25519 public key bytes.");
  }
  const raw = Buffer.from(jwk.x, "base64url");
  if (raw.length !== 32) throw new Error("Ed25519 public key must be 32 bytes.");
  return raw;
}

function parseRawEd25519PublicKey(input: KeyObject | string | Buffer): Buffer | null {
  try {
    if (typeof input === "string") {
      const trimmed = input.trim();
      if (trimmed.startsWith("-----BEGIN ")) {
        return rawEd25519PublicKeyFromKeyObject(createPublicKey(trimmed));
      }
      const raw = decodeBase64Strict(trimmed, 32);
      if (raw) return raw;
      const der = decodeBase64Strict(trimmed);
      if (der) return rawEd25519PublicKeyFromKeyObject(createPublicKey({ key: der, format: "der", type: "spki" }));
      return null;
    }
    if (Buffer.isBuffer(input)) {
      if (input.length === 32) return Buffer.from(input);
      return rawEd25519PublicKeyFromKeyObject(createPublicKey({ key: input, format: "der", type: "spki" }));
    }
    return rawEd25519PublicKeyFromKeyObject(input.type === "private" ? createPublicKey(input) : input);
  } catch {
    return null;
  }
}

function publicKeyObjectFromRaw(raw: Buffer): KeyObject {
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") },
    format: "jwk",
  });
}

function loadEd25519PrivateKey(privateKeyPemOrDer: string | Buffer | KeyObject): KeyObject {
  let key: KeyObject;
  if (typeof privateKeyPemOrDer === "string") {
    key = createPrivateKey(privateKeyPemOrDer);
  } else if (Buffer.isBuffer(privateKeyPemOrDer)) {
    key = createPrivateKey({ key: privateKeyPemOrDer, format: "der", type: "pkcs8" });
  } else {
    key = privateKeyPemOrDer;
  }
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") {
    throw new Error("Verifier receipt signing requires an Ed25519 private key.");
  }
  return key;
}

/** Exports an Ed25519 public/private KeyObject, PEM, or SPKI DER as a raw 32-byte Base64 string. */
export function exportEd25519PublicKeyBase64(key: KeyObject | string | Buffer): string {
  const raw = parseRawEd25519PublicKey(key);
  if (!raw) throw new Error("Expected a valid Ed25519 public key.");
  return raw.toString("base64");
}

/** Computes the lowercase SHA-256 fingerprint of a raw 32-byte Ed25519 public key. */
export function ed25519PublicKeyFingerprint(publicKeyBase64: string): string {
  const raw = parseRawEd25519PublicKey(publicKeyBase64);
  if (!raw) throw new Error("Expected a valid Ed25519 public key.");
  return createHash("sha256").update(raw).digest("hex");
}

/** Signs a validated verifier receipt using domain-separated Ed25519 (`orvlet.verifier-receipt.v1\n`). */
export function signVerifierReceipt(
  receipt: VerifierReceipt,
  privateKeyPemOrDer: string | Buffer | KeyObject,
): SignedVerifierReceipt {
  const parsed = verifierReceiptSchema.parse(receipt);
  const privateKey = loadEd25519PrivateKey(privateKeyPemOrDer);
  const payloadBytes = Buffer.from(canonicalizeVerifierReceipt(parsed), "utf8");
  const signatureBytes = sign(null, Buffer.concat([DOMAIN_BUFFER, payloadBytes]), privateKey);
  const rawPublicKey = rawEd25519PublicKeyFromKeyObject(createPublicKey(privateKey));
  const fingerprint = createHash("sha256").update(rawPublicKey).digest("hex");
  return {
    receipt: parsed,
    signature: {
      algorithm: "Ed25519",
      publicKey: rawPublicKey.toString("base64"),
      signature: signatureBytes.toString("base64"),
      fingerprint,
    },
  };
}

/** Verifies a signed verifier receipt envelope using domain-separated Ed25519. Fails closed on any error. */
export function verifyVerifierReceiptSignature(
  signedReceipt: SignedVerifierReceipt,
  publicKeyBase64?: string,
): boolean {
  const parsed = signedVerifierReceiptSchema.safeParse(signedReceipt);
  if (!parsed.success) return false;
  const envelopeKey = decodeBase64Strict(parsed.data.signature.publicKey, 32);
  const signatureBytes = decodeBase64Strict(parsed.data.signature.signature, 64);
  if (!envelopeKey || !signatureBytes) return false;
  if (parsed.data.signature.fingerprint !== undefined) {
    const computed = createHash("sha256").update(envelopeKey).digest("hex");
    if (computed !== parsed.data.signature.fingerprint) return false;
  }
  let verificationKey = envelopeKey;
  if (publicKeyBase64 !== undefined) {
    const expectedKey = parseRawEd25519PublicKey(publicKeyBase64);
    if (!expectedKey || !timingSafeEqual(expectedKey, envelopeKey)) return false;
    verificationKey = expectedKey;
  }
  try {
    const payloadBytes = Buffer.from(canonicalizeVerifierReceipt(parsed.data.receipt), "utf8");
    return verify(null, Buffer.concat([DOMAIN_BUFFER, payloadBytes]), publicKeyObjectFromRaw(verificationKey), signatureBytes);
  } catch {
    return false;
  }
}

function hasMissingToolchain(toolchainVersions: Record<string, string>, requiredToolchains?: readonly string[]): boolean {
  const entries = Object.entries(toolchainVersions);
  if (entries.length === 0) return true;
  for (const [, version] of entries) {
    const trimmed = version.trim();
    if (!trimmed || MISSING_TOOLCHAIN_VALUE.test(trimmed)) return true;
  }
  for (const required of requiredToolchains ?? []) {
    const value = toolchainVersions[required];
    if (typeof value !== "string" || !value.trim() || MISSING_TOOLCHAIN_VALUE.test(value.trim())) return true;
  }
  return false;
}

function isSignedEnvelopeCandidate(value: unknown): value is { receipt: unknown; signature: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "receipt" in value && "signature" in value;
}

/**
 * Evaluates a verifier receipt (unsigned or signed) under fail-closed promotion rules.
 * Resolves `"PASS"` only when every integrity, assertion, unanimity, toolchain, revision,
 * and (when required) Ed25519 trust requirement passes.
 */
export function evaluateVerifierReceipt(
  input: VerifierReceipt | SignedVerifierReceipt | WispVerifierAuditReceipt | unknown,
  policy: VerifierReceiptPolicy = {},
): VerifierReceiptEvaluation {
  if (isWispVerifierAuditReceiptCandidate(input)) {
    return verifyWispVerifierAuditReceipt(input, policy);
  }
  const isEnvelope = isSignedEnvelopeCandidate(input);
  const receiptRaw = isEnvelope ? input.receipt : input;
  const parsedReceipt = verifierReceiptSchema.safeParse(receiptRaw);
  if (!parsedReceipt.success) {
    return { status: "incomplete", passed: false, verdict: null, signatureVerified: false, reasons: ["invalid_receipt_schema"] };
  }
  const receipt = parsedReceipt.data;
  const incompleteReasons: string[] = [];
  let signatureVerified = false;
  let publicKeyFingerprint: string | undefined;

  if (isEnvelope) {
    const parsedEnvelope = signedVerifierReceiptSchema.safeParse(input);
    if (!parsedEnvelope.success) {
      incompleteReasons.push("signature_invalid");
    } else if (!verifyVerifierReceiptSignature(parsedEnvelope.data)) {
      incompleteReasons.push("signature_invalid");
    } else {
      const rawKey = decodeBase64Strict(parsedEnvelope.data.signature.publicKey, 32)!;
      publicKeyFingerprint = createHash("sha256").update(rawKey).digest("hex");
      if (policy.trustedPublicKeys !== undefined) {
        if (policy.trustedPublicKeys.length === 0) {
          incompleteReasons.push("no_trusted_public_keys");
        } else {
          const trusted = policy.trustedPublicKeys.some((candidate) => verifyVerifierReceiptSignature(parsedEnvelope.data, candidate));
          if (!trusted) incompleteReasons.push("signature_untrusted");
          else signatureVerified = true;
        }
      } else if (policy.requireSignature) {
        incompleteReasons.push("no_trusted_public_keys");
      } else {
        signatureVerified = true;
      }
    }
  } else if (policy.requireSignature) {
    incompleteReasons.push("signature_missing");
  }

  if (hasMissingToolchain(receipt.toolchainVersions, policy.requiredToolchains)) {
    incompleteReasons.push("missing_toolchain");
  }
  const minRunCount = policy.minRunCount ?? 1;
  if (!Number.isInteger(minRunCount) || minRunCount < 1 || receipt.runCount < minRunCount) {
    incompleteReasons.push("insufficient_run_count");
  }
  if (!receipt.unanimous) {
    incompleteReasons.push("non_unanimous_runs");
  }
  if (policy.expectedVerifierRevisionSha256 !== undefined && receipt.verifierRevisionSha256 !== policy.expectedVerifierRevisionSha256) {
    incompleteReasons.push("verifier_revision_mismatch");
  }
  if (policy.expectedCandidateRevision !== undefined && receipt.candidateRevision !== policy.expectedCandidateRevision) {
    incompleteReasons.push("candidate_revision_mismatch");
  }
  if (policy.expectedSandboxProfileSha256 !== undefined && receipt.sandboxProfileSha256 !== policy.expectedSandboxProfileSha256) {
    incompleteReasons.push("sandbox_profile_mismatch");
  }
  if (receipt.verdict === "NO_TESTS") incompleteReasons.push(VERDICT_FAIL_REASON.NO_TESTS);
  if (receipt.verdict === "INFRA_ERROR") incompleteReasons.push(VERDICT_FAIL_REASON.INFRA_ERROR);
  if (receipt.verdict === "PASS") {
    if (receipt.exitCode !== 0) incompleteReasons.push("nonzero_exit_code");
    if (receipt.executedAssertions <= 0) incompleteReasons.push("zero_executed_assertions");
  }

  const deduped = [...new Set(incompleteReasons)];
  const base = {
    verdict: receipt.verdict,
    signatureVerified,
    ...(publicKeyFingerprint ? { publicKeyFingerprint } : {}),
  };
  if (deduped.length > 0) {
    return { ...base, status: "incomplete", passed: false, reasons: deduped };
  }
  if (receipt.verdict === "PASS") {
    return { ...base, status: "PASS", passed: true, reasons: [] };
  }
  return { ...base, status: "FAIL", passed: false, reasons: [VERDICT_FAIL_REASON[receipt.verdict]] };
}
