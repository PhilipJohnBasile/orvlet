/**
 * Wire schemas of the tamper-evident audit log (specs/audit-log.md): the agent's `audit/list` and
 * `audit/verify` methods and the agent → owning Host signing key request. Pure.
 */
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

export const AUDIT_SIGNING_KEY_CREDENTIAL = "storage:audit-signing-key";
/** The Secure Enclave key record (public key, opaque key blob, retired keys); specs/audit-log-secure-enclave-v153.md. */
export const AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL = "storage:audit-signing-hardware-key";
/** Absolute path of the bundled `orvlet-audit-signing` helper, passed by Main to each Host. */
export const AUDIT_SIGNING_HELPER_PATH_ENV = "ORVLET_AUDIT_SIGNING_HELPER_PATH";
/** The newest signed entry the Host was told about (its trust anchor), in the Host's credential store. */
export const AUDIT_ANCHOR_CREDENTIAL = "storage:audit-anchor";
const KEY_ID = /^[0-9a-f]{16}$/u;
const HEX64 = /^[0-9a-f]{64}$/u;

/** Which key signs new entries: a Secure Enclave P-256 key, or the software Ed25519 fallback. */
export const auditSigningBackendSchema = z.enum(["secure-enclave-p256", "software-ed25519"]);
export type AuditSigningBackend = z.infer<typeof auditSigningBackendSchema>;
const publicKeyBase64 = z.string().min(40).max(200);
export const auditRetiredKeySchema = z.strictObject({
  keyId: z.string().regex(KEY_ID),
  /** SPKI DER, base64. */
  publicKey: publicKeyBase64,
});
export type AuditRetiredKey = z.infer<typeof auditRetiredKeySchema>;
/** What the list and verify results say about how this host signs (never silent about a fallback). */
const signingStatusFields = {
  signingBackend: auditSigningBackendSchema.optional(),
  /** Why entries are not hardware-signed (software fallback) or not signed (Secure Enclave failing). */
  signingNotice: z.string().max(500).optional(),
  /** Earlier keys of this host, oldest first; entries they signed before the rotation stay trusted. */
  retiredKeys: z.array(auditRetiredKeySchema).max(16).optional(),
};

export const auditEntryKindSchema = z.enum(["approval", "execution"]);
export const auditEntryOutcomeSchema = z.enum(["allowed", "denied", "completed", "failed", "cancelled"]);

export const auditEntrySchema = z.strictObject({
  seq: z.number().int().positive(),
  time: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  workspacePath: z.string().optional(),
  workspaceIdentity: z.string().optional(),
  remoteSessionId: z.string().optional(),
  kind: auditEntryKindSchema,
  toolName: z.string().min(1),
  toolCallId: z.string().min(1),
  outcome: auditEntryOutcomeSchema,
  inputDigest: z.string().regex(HEX64).optional(),
  prevHash: z.string().regex(HEX64),
  hash: z.string().regex(HEX64),
  keyId: z.string().regex(KEY_ID).optional(),
  signature: z.string().optional(),
});
export type AuditLogEntry = z.infer<typeof auditEntrySchema>;

export const auditListParamsSchema = z.strictObject({
  workspace: orvletWorkspaceRefSchema,
  limit: z.number().int().min(1).max(1_000).optional(),
  beforeSeq: z.number().int().positive().optional(),
  toolName: z.string().min(1).max(200).optional(),
  kind: auditEntryKindSchema.optional(),
  outcome: auditEntryOutcomeSchema.optional(),
  since: z.number().int().nonnegative().optional(),
});
export type AuditListParams = z.infer<typeof auditListParamsSchema>;

export const auditListResultSchema = z.strictObject({
  entries: z.array(auditEntrySchema),
  /** The key that signs new entries on this host, when its Host holds one. */
  keyId: z.string().regex(KEY_ID).optional(),
  /** Its public key (SPKI DER, base64), for `orvlet audit verify --public-key`. */
  publicKey: z.string().max(200).optional(),
  ...signingStatusFields,
});
export type AuditListResult = z.infer<typeof auditListResultSchema>;

export const auditVerifyParamsSchema = z.strictObject({
  workspace: orvletWorkspaceRefSchema,
  /** The Host's recorded head: the result then carries that entry's hash (`anchorHash`). */
  anchorSeq: z.number().int().positive().optional(),
});
export const auditVerifyResultSchema = z.strictObject({
  ok: z.boolean(),
  checked: z.number().int().nonnegative(),
  signed: z.number().int().nonnegative(),
  unsigned: z.number().int().nonnegative(),
  unverifiedSignatures: z.number().int().nonnegative(),
  firstInvalidSeq: z.number().int().positive().optional(),
  problem: z.string().optional(),
  /** Every problem found, in log order (verification does not stop at the first one). */
  problems: z.array(z.strictObject({ seq: z.number().int().positive(), problem: z.string().max(1_000) })).max(100).optional(),
  problemCount: z.number().int().nonnegative().optional(),
  keyId: z.string().regex(KEY_ID).optional(),
  publicKey: z.string().max(200).optional(),
  headSeq: z.number().int().positive().optional(),
  headHash: z.string().regex(HEX64).optional(),
  anchorHash: z.string().regex(HEX64).optional(),
  /** The newest entry this Host recorded, when it checked the log against it. */
  anchoredSeq: z.number().int().positive().optional(),
  ...signingStatusFields,
});
export type AuditVerifyResultWire = z.infer<typeof auditVerifyResultSchema>;

// `interaction/requestAuditSigningKey` (agent → its own Host, over the private stdio pipe).
export const auditSigningKeyRequestParamsSchema = z.strictObject({ requestId: z.string().min(1).max(200) });
export const auditSigningKeyResponseSchema = z.union([
  // Software Ed25519 key (fallback): the agent signs with it itself.
  z.strictObject({
    ok: z.literal(true),
    keyId: z.string().regex(KEY_ID),
    /** PKCS#8 DER of the Ed25519 private key, base64. */
    privateKey: z.string().min(40).max(400),
    backend: z.literal("software-ed25519").optional(),
    /** Why this host does not sign with the Secure Enclave. */
    notice: z.string().max(500).optional(),
    retiredKeys: z.array(auditRetiredKeySchema).max(16).optional(),
  }),
  // Secure Enclave P-256 key: public material only; the Host signs (`interaction/signAuditHash`).
  z.strictObject({
    ok: z.literal(true),
    backend: z.literal("secure-enclave-p256"),
    keyId: z.string().regex(KEY_ID),
    /** SPKI DER of the P-256 public key, base64. */
    publicKey: publicKeyBase64,
    retiredKeys: z.array(auditRetiredKeySchema).max(16).optional(),
    /** Set when the Host replaced a damaged key record (specs/audit-log-secure-enclave-v153.md). */
    notice: z.string().max(500).optional(),
  }),
  z.strictObject({ ok: z.literal(false), errorMessage: z.string() }),
]);
export type AuditSigningKeyResponse = z.infer<typeof auditSigningKeyResponseSchema>;

// `interaction/signAuditHash` (agent → its own Host): the Host signs one entry hash with its active
// Secure Enclave key and returns only the signature.
export const auditSignHashParamsSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  keyId: z.string().regex(KEY_ID),
  hash: z.string().regex(HEX64),
});
export type AuditSignHashParams = z.infer<typeof auditSignHashParamsSchema>;
export const auditSignHashResponseSchema = z.discriminatedUnion("ok", [
  /** ASN.1 DER ECDSA P-256 signature over SHA-256 of the hash bytes, base64. */
  z.strictObject({ ok: z.literal(true), signature: z.string().min(8).max(200) }),
  z.strictObject({ ok: z.literal(false), errorMessage: z.string().max(500) }),
]);
export type AuditSignHashResponse = z.infer<typeof auditSignHashResponseSchema>;

// `interaction/recordAuditHead` (agent → its own Host after a signed append): the Host keeps the
// newest signed entry outside the database, so removing or replacing entries is detected.
export const auditHeadSchema = z.strictObject({
  seq: z.number().int().positive(),
  hash: z.string().regex(HEX64),
  keyId: z.string().regex(KEY_ID),
  /** The entry's own signature of the hash bytes (Ed25519 or ECDSA P-256), base64. */
  signature: z.string().min(40).max(200),
});
export type AuditHeadWire = z.infer<typeof auditHeadSchema>;
export const auditHeadRecordParamsSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  head: auditHeadSchema,
});
export const auditHeadRecordResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), errorMessage: z.string() }),
]);
