// Tamper-evident audit log of tool approvals and executions (specs/audit-log.md). Each machine's
// agent appends to its own session store; entries are hash-chained and, when the owning Host holds
// the signing key, signed with its Secure Enclave P-256 key (the Host signs) or its software Ed25519
// key (specs/audit-log-secure-enclave-v153.md).

export type AuditEntryKind = "approval" | "execution";
export type AuditEntryOutcome = "allowed" | "denied" | "completed" | "failed" | "cancelled";

export interface AuditEntryInput {
  /** Milliseconds since the epoch. */
  time: number;
  sessionId: string;
  workspacePath?: string;
  /** `workspaceIdentity?.trim() || workspacePath` of the task's project. */
  workspaceIdentity?: string;
  /** The remote session id when the agent serves a remote workspace. */
  remoteSessionId?: string;
  kind: AuditEntryKind;
  toolName: string;
  toolCallId: string;
  outcome: AuditEntryOutcome;
  /** SHA-256 (hex) of the tool input's canonical JSON; the input itself is not stored. */
  inputDigest?: string;
}

export interface AuditEntry extends AuditEntryInput {
  seq: number;
  /** SHA-256 (hex) of the previous entry, or 64 zeros for the first. */
  prevHash: string;
  hash: string;
  /** First 16 hex characters of SHA-256 of the signing public key (SPKI DER). */
  keyId?: string;
  /** Signature of the hash bytes (Ed25519, or DER ECDSA P-256 with SHA-256), base64. */
  signature?: string;
}

export interface AuditLogQuery {
  limit?: number;
  /** Entries with a smaller sequence number (paging backwards). */
  beforeSeq?: number;
  sessionId?: string;
  toolName?: string;
  kind?: AuditEntryKind;
  outcome?: AuditEntryOutcome;
  workspaceIdentity?: string;
  since?: number;
}

export interface AuditVerifyProblem {
  seq: number;
  problem: string;
}

export interface AuditVerifyResult {
  ok: boolean;
  checked: number;
  signed: number;
  unsigned: number;
  /** Signed entries whose key was not given, so their signature could not be checked. */
  unverifiedSignatures: number;
  /** The first problem (also first in `problems`). */
  firstInvalidSeq?: number;
  problem?: string;
  /** Every problem found, in log order, at most one per entry (the first 100 are listed). */
  problems?: AuditVerifyProblem[];
  /** How many problems were found in all. */
  problemCount?: number;
  /** Sequence number and hash of the newest entry (absent for an empty log). */
  headSeq?: number;
  headHash?: string;
  /** Hash of the entry `anchorSeq` asked for, when it exists. */
  anchorHash?: string;
}

export interface AuditVerifyOptions {
  /**
   * With a key given: every entry must be signed by one of the given keys. An unsigned entry or one
   * signed by another key fails, because it cannot be told apart from a forged one.
   */
  strict?: boolean;
  /** Also return the hash of this entry (the Host's recorded head, specs/audit-log.md). */
  anchorSeq?: number;
  /**
   * Key ids from oldest to newest (retired keys, then the active one). With `strict`, an entry signed
   * by an older key after one signed by a newer key fails.
   */
  keyOrder?: readonly string[];
}

/** The newest entry after a signed append, reported to the owning Host as its trust anchor. */
export interface AuditHead {
  seq: number;
  hash: string;
  keyId: string;
  signature: string;
}

/** A public key this machine signed the log with (SPKI DER). */
export interface AuditPublicKey {
  keyId: string;
  publicKeyDer: Uint8Array;
}

export type AuditSigningBackend = "secure-enclave-p256" | "software-ed25519";

/** The software Ed25519 key handed out by the Host (the agent signs). */
export interface AuditSoftwareSigningKey {
  backend?: "software-ed25519";
  keyId: string;
  /** PKCS#8 DER of the Ed25519 private key. */
  privateKeyDer: Uint8Array;
  /** Why the Host does not sign with the Secure Enclave. */
  notice?: string;
  retiredKeys?: readonly AuditPublicKey[];
}

/** A Secure Enclave P-256 key: public material only; the owning Host signs each entry hash. */
export interface AuditHardwareSigningKey {
  backend: "secure-enclave-p256";
  keyId: string;
  /** SPKI DER of the P-256 public key. */
  publicKeyDer: Uint8Array;
  retiredKeys?: readonly AuditPublicKey[];
  /** Set when the Host replaced a damaged key record. */
  notice?: string;
  /** DER ECDSA P-256 signature over SHA-256 of the 32 hash bytes. */
  sign(hash: Uint8Array): Promise<Uint8Array>;
}

export type AuditSigningKey = AuditSoftwareSigningKey | AuditHardwareSigningKey;

/** How this machine signs new entries, for the list and verify results. */
export interface AuditSigningInfo {
  backend?: AuditSigningBackend;
  /** The active key. */
  key?: AuditPublicKey;
  /** Earlier keys, oldest first. */
  retiredKeys: AuditPublicKey[];
  /** Why entries are not hardware-signed, or not signed at all right now. */
  notice?: string;
}

/** Returned by an append whose entry could not be signed (it is stored chained but unsigned). */
export interface AuditAppendResult {
  unsignedReason?: string;
}

export interface AuditLogPort {
  appendAuditEntry(input: AuditEntryInput): Promise<void | AuditAppendResult>;
  listAuditEntries(query?: AuditLogQuery): Promise<AuditEntry[]>;
  /** `publicKeys` maps key ids to SPKI DER public keys; a signature by another key is not trusted. */
  verifyAuditLog(publicKeys: Record<string, Uint8Array>, options?: AuditVerifyOptions): Promise<AuditVerifyResult>;
}
