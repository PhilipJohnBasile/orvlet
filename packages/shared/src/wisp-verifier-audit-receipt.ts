/**
 * 1-to-1 Python `wisp_verifier_fp_audit_v1` Ed25519 receipt verification and
 * byte-for-byte `json.dumps(obj, sort_keys=True, separators=(",", ":"))` canonicalization
 * (specs/claim-capsules-and-verifier-receipts.md). Node built-ins (`node:crypto`) only.
 */
import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import {
  canonicalizeRawPythonJson,
  compareUnicodeCodePoints,
  escapePythonJsonString,
} from "./python-raw-json.js";

export const WISP_VERIFIER_AUDIT_SCHEMA_VERSION = "wisp_verifier_fp_audit_v1" as const;

export interface WispVerifierAuditEvaluation {
  readonly status: "PASS" | "FAIL" | "incomplete";
  readonly passed: boolean;
  readonly verdict: "PASS" | null;
  readonly signatureVerified: boolean;
  readonly publicKeyFingerprint?: string;
  readonly reasons: readonly string[];
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const BASE64_STRICT = /^[A-Za-z0-9+/]+={0,2}$/u;

export const wispVerifierAuditSignatureSchema = z
  .object({
    alg: z.literal("ed25519"),
    key_id: z.string().trim().min(1).max(128),
    public_key_path: z.string().min(1).max(4096).optional(),
    canonical_payload_sha256: z.string().regex(SHA256_HEX),
    sig_b64: z.string().min(1).max(256),
  })
  .passthrough();

export type WispVerifierAuditSignature = z.infer<typeof wispVerifierAuditSignatureSchema>;

export const wispVerifierAuditReceiptSchema = z
  .object({
    schema_version: z.literal(WISP_VERIFIER_AUDIT_SCHEMA_VERSION),
    mode: z.string().trim().min(1).max(128),
    verifier_revision_sha256: z.string().regex(SHA256_HEX),
    promotion_eligible: z.boolean(),
    negative_summary: z
      .object({
        pooled_fp: z.number().int().nonnegative(),
        infra_errors: z.number().int().nonnegative(),
      })
      .passthrough(),
    positive_perturbation_summary: z
      .object({
        infra_errors: z.number().int().nonnegative(),
      })
      .passthrough(),
    known_dirty_mutant_summary: z
      .object({
        passed: z.boolean(),
      })
      .passthrough(),
    behavioral_gate_self_tests: z.record(z.string().min(1), z.boolean()),
    signature: wispVerifierAuditSignatureSchema.optional(),
  })
  .passthrough();

export type WispVerifierAuditReceipt = z.infer<typeof wispVerifierAuditReceiptSchema>;

export interface WispVerifierAuditPolicy {
  readonly expectedVerifierRevisionSha256?: string;
  /** Defaults to `true` (unsigned or untrusted receipts fail closed unless explicitly set to `false`). */
  readonly requireSignature?: boolean;
  /** SPKI PEM strings or raw 32-byte Base64 Ed25519 public keys. */
  readonly trustedPublicKeys?: readonly string[];
  /**
   * Optional raw JSON text of the receipt, preserving exact Python float lexemes (`0.0`, `12.0`)
   * that `JSON.parse()` collapses to integers. Rejects duplicate object keys fail-closed.
   */
  readonly rawReceiptJson?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function areJsonValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return Object.is(left, right);
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!areJsonValuesEqual(left[index], right[index])) return false;
    }
    return true;
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || !areJsonValuesEqual(left[key], right[key])) return false;
  }
  return true;
}

/** True when `value` carries `schema_version === "wisp_verifier_fp_audit_v1"`. */
export function isWispVerifierAuditReceiptCandidate(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && value.schema_version === WISP_VERIFIER_AUDIT_SCHEMA_VERSION;
}

/**
 * Serializes `value` byte-for-byte identically to Python's
 * `json.dumps(obj, sort_keys=True, separators=(",", ":"))` (with `ensure_ascii=True`).
 * Note: JavaScript `number` values cannot distinguish `0.0` from `0`; pass raw JSON text to
 * `canonicalizeRawPythonJson` / `verifyWispVerifierAuditReceiptJson` when float lexemes matter.
 */
export function canonicalizePythonJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Non-finite numbers cannot be serialized as canonical Python JSON.");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string") return escapePythonJsonString(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalizePythonJson(entry === undefined ? null : entry)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort(compareUnicodeCodePoints);
    const parts = keys.map((key) => `${escapePythonJsonString(key)}:${canonicalizePythonJson(record[key])}`);
    return `{${parts.join(",")}}`;
  }
  throw new Error(`Unsupported value type for Python JSON canonicalization: ${typeof value}`);
}

function decodeBase64Strict(text: string, expectedBytes?: number): Buffer | null {
  if (!text || text.length % 4 !== 0 || !BASE64_STRICT.test(text)) return null;
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) return null;
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) return null;
  return bytes;
}

interface ParsedTrustedKey {
  readonly isPem: boolean;
  readonly rawBytes: Buffer;
  readonly keyObject: KeyObject;
  readonly pemKeyIds: readonly string[];
}

function parseTrustedEd25519Key(input: string): ParsedTrustedKey | null {
  try {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("-----BEGIN ")) {
      const keyObject = createPublicKey(trimmed);
      if (keyObject.asymmetricKeyType !== "ed25519") return null;
      const jwk = keyObject.export({ format: "jwk" });
      if (jwk.crv !== "Ed25519" || typeof jwk.x !== "string") return null;
      const rawBytes = Buffer.from(jwk.x, "base64url");
      if (rawBytes.length !== 32) return null;
      const canonicalPem = keyObject.export({ format: "pem", type: "spki" }).toString();
      const pemKeyIds = [
        createHash("sha256").update(Buffer.from(input, "utf8")).digest("hex").slice(0, 16),
        createHash("sha256").update(Buffer.from(canonicalPem, "utf8")).digest("hex").slice(0, 16),
      ];
      return { isPem: true, rawBytes, keyObject, pemKeyIds: [...new Set(pemKeyIds)] };
    }
    const raw = decodeBase64Strict(trimmed, 32);
    if (raw) {
      const keyObject = createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") },
        format: "jwk",
      });
      return { isPem: false, rawBytes: raw, keyObject, pemKeyIds: [] };
    }
    const der = decodeBase64Strict(trimmed);
    if (!der) return null;
    const keyObject = createPublicKey({ key: der, format: "der", type: "spki" });
    if (keyObject.asymmetricKeyType !== "ed25519") return null;
    const jwk = keyObject.export({ format: "jwk" });
    if (jwk.crv !== "Ed25519" || typeof jwk.x !== "string") return null;
    const rawBytes = Buffer.from(jwk.x, "base64url");
    if (rawBytes.length !== 32) return null;
    return { isPem: false, rawBytes, keyObject, pemKeyIds: [] };
  } catch {
    return null;
  }
}

function sha256EqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Verifies a Python `wisp_verifier_fp_audit_v1` Ed25519 audit receipt fail-closed.
 * Never accepts unsigned or untrusted keys when `policy.requireSignature !== false`.
 */
export function verifyWispVerifierAuditReceipt(
  receipt: unknown,
  policy: WispVerifierAuditPolicy = {},
): WispVerifierAuditEvaluation {
  if (!isPlainRecord(receipt)) {
    return { status: "incomplete", passed: false, verdict: null, signatureVerified: false, reasons: ["invalid_receipt_schema"] };
  }
  let effectiveReceipt: Record<string, unknown> = receipt;
  if (policy.rawReceiptJson !== undefined) {
    let parsedRaw: unknown;
    try {
      // Strictly parse raw JSON first so duplicate object keys anywhere in the receipt fail closed.
      canonicalizeRawPythonJson(policy.rawReceiptJson);
      parsedRaw = JSON.parse(policy.rawReceiptJson) as unknown;
    } catch {
      return { status: "incomplete", passed: false, verdict: null, signatureVerified: false, reasons: ["invalid_receipt_schema"] };
    }
    if (!isPlainRecord(parsedRaw)) {
      return { status: "incomplete", passed: false, verdict: null, signatureVerified: false, reasons: ["invalid_receipt_schema"] };
    }
    if (!areJsonValuesEqual(receipt, parsedRaw)) {
      return { status: "incomplete", passed: false, verdict: null, signatureVerified: false, reasons: ["raw_receipt_mismatch"] };
    }
    effectiveReceipt = parsedRaw;
  }
  const hasSignatureField = effectiveReceipt.signature !== undefined;
  const payloadWithoutSignature: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(effectiveReceipt)) {
    if (key !== "signature" && value !== undefined) {
      payloadWithoutSignature[key] = value;
    }
  }
  const parsedBody = wispVerifierAuditReceiptSchema.safeParse(payloadWithoutSignature);
  if (!parsedBody.success) {
    return { status: "incomplete", passed: false, verdict: null, signatureVerified: false, reasons: ["invalid_receipt_schema"] };
  }

  const data = parsedBody.data;
  const incompleteReasons: string[] = [];
  const failReasons: string[] = [];
  let signatureVerified = false;
  let publicKeyFingerprint: string | undefined;

  if (data.mode !== "full") {
    incompleteReasons.push("non_full_audit_mode_rejected");
  }
  if (
    policy.expectedVerifierRevisionSha256 !== undefined &&
    data.verifier_revision_sha256 !== policy.expectedVerifierRevisionSha256
  ) {
    incompleteReasons.push("verifier_revision_mismatch");
  }

  const requireSignature = policy.requireSignature !== false;
  if (!hasSignatureField) {
    if (requireSignature) incompleteReasons.push("signature_missing");
  } else {
    const parsedSig = wispVerifierAuditSignatureSchema.safeParse(effectiveReceipt.signature);
    if (!parsedSig.success) {
      incompleteReasons.push("signature_invalid");
    } else {
      const sig = parsedSig.data;
      let canonBytes: Buffer | null = null;
      try {
        const canonical =
          policy.rawReceiptJson !== undefined
            ? canonicalizeRawPythonJson(policy.rawReceiptJson, new Set(["signature"]))
            : canonicalizePythonJson(payloadWithoutSignature);
        canonBytes = Buffer.from(canonical, "utf8");
      } catch {
        incompleteReasons.push("invalid_receipt_schema");
      }
      const computedDigest = canonBytes ? createHash("sha256").update(canonBytes).digest("hex") : null;
      const digestMatches = computedDigest !== null && sha256EqualHex(computedDigest, sig.canonical_payload_sha256);
      if (!digestMatches) {
        incompleteReasons.push("payload_digest_mismatch");
      }
      const sigBytes = decodeBase64Strict(sig.sig_b64, 64);
      if (!sigBytes) {
        incompleteReasons.push("signature_invalid");
      }

      const trustedInputs = policy.trustedPublicKeys;
      if (trustedInputs === undefined || trustedInputs.length === 0) {
        if (requireSignature || trustedInputs !== undefined) {
          incompleteReasons.push("no_trusted_public_keys");
        }
      } else if (canonBytes && digestMatches && sigBytes) {
        const parsedKeys = trustedInputs.map(parseTrustedEd25519Key).filter((k): k is ParsedTrustedKey => k !== null);
        if (parsedKeys.length === 0) {
          incompleteReasons.push("no_trusted_public_keys");
        } else {
          let sawKeyIdMismatch = false;
          const allPem = parsedKeys.every((entry) => entry.isPem);
          const anyPemMatchedKeyId = parsedKeys.some((entry) => entry.isPem && entry.pemKeyIds.includes(sig.key_id));

          for (const candidate of parsedKeys) {
            let sigOk = false;
            try {
              sigOk = verify(null, canonBytes, candidate.keyObject, sigBytes);
            } catch {
              sigOk = false;
            }
            if (!sigOk) continue;
            if (candidate.isPem && !candidate.pemKeyIds.includes(sig.key_id)) {
              sawKeyIdMismatch = true;
              continue;
            }
            signatureVerified = true;
            publicKeyFingerprint = createHash("sha256").update(candidate.rawBytes).digest("hex");
            break;
          }

          if (!signatureVerified) {
            if (sawKeyIdMismatch) incompleteReasons.push("signature_key_id_mismatch");
            else if (allPem && !anyPemMatchedKeyId) incompleteReasons.push("signature_untrusted");
            else incompleteReasons.push("signature_invalid");
          }
        }
      }
    }
  }

  if (data.negative_summary.infra_errors > 0) incompleteReasons.push("negative_infra_errors");
  if (data.positive_perturbation_summary.infra_errors > 0) incompleteReasons.push("positive_perturbation_infra_errors");

  if (data.negative_summary.pooled_fp > 0) failReasons.push("pooled_fp_nonzero");
  if (data.known_dirty_mutant_summary.passed !== true) failReasons.push("known_dirty_mutant_failed");
  const selfTests = Object.entries(data.behavioral_gate_self_tests);
  if (selfTests.length === 0 || selfTests.some(([, passed]) => passed !== true)) {
    failReasons.push("behavioral_gate_self_tests_failed");
  }
  if (data.promotion_eligible !== true) failReasons.push("promotion_eligible_false");

  const base = {
    signatureVerified,
    ...(publicKeyFingerprint ? { publicKeyFingerprint } : {}),
  };
  if (incompleteReasons.length > 0) {
    return { ...base, status: "incomplete", passed: false, verdict: null, reasons: [...new Set(incompleteReasons)] };
  }
  if (failReasons.length > 0) {
    return { ...base, status: "FAIL", passed: false, verdict: null, reasons: [...new Set(failReasons)] };
  }
  return { ...base, status: "PASS", passed: true, verdict: "PASS", reasons: [] };
}

/**
 * Parses and verifies a raw JSON `wisp_verifier_fp_audit_v1` receipt string while preserving exact
 * Python numeric lexemes (`0.0`, `12.0`, etc.) and rejecting duplicate object keys fail-closed.
 */
export function verifyWispVerifierAuditReceiptJson(
  rawJsonText: string,
  policy: Omit<WispVerifierAuditPolicy, "rawReceiptJson"> = {},
): WispVerifierAuditEvaluation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText) as unknown;
  } catch {
    return { status: "incomplete", passed: false, verdict: null, signatureVerified: false, reasons: ["invalid_receipt_schema"] };
  }
  return verifyWispVerifierAuditReceipt(parsed, { ...policy, rawReceiptJson: rawJsonText });
}
