// Tamper-evident audit log (specs/audit-log.md): every entry carries the SHA-256 of the previous
// entry, and is signed when a signing key is available: by the owning Host's Secure Enclave P-256 key
// (the Host signs, specs/audit-log-secure-enclave-v153.md) or with its software Ed25519 key. Appends
// from several agent processes are serialized by an immediate SQLite transaction, so the chain stays
// linear.

import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AuditEntry,
  AuditEntryInput,
  AuditHead,
  AuditLogQuery,
  AuditPublicKey,
  AuditSigningBackend,
  AuditSigningInfo,
  AuditSigningKey,
  AuditVerifyOptions,
  AuditVerifyResult,
} from "@orvlet/contracts";

export const AUDIT_GENESIS_HASH = "0".repeat(64);

/** A signer the store appends with: the software key signs here, a hardware key through the Host. */
export type AuditSigner =
  | {
      kind: "local";
      backend: "software-ed25519";
      keyId: string;
      privateKey: KeyObject;
      publicKeyDer: Uint8Array;
      retiredKeys: AuditPublicKey[];
      notice?: string;
    }
  | {
      kind: "remote";
      backend: "secure-enclave-p256";
      keyId: string;
      publicKeyDer: Uint8Array;
      retiredKeys: AuditPublicKey[];
      /** From the Host (a replaced damaged key record); a signing failure is reported first. */
      notice?: string;
      sign(hash: Uint8Array): Promise<Uint8Array>;
    };

type AuditSigningKeyProvider = () => Promise<AuditSigningKey | undefined>;
let signingKeyProvider: AuditSigningKeyProvider | undefined;
let signerPromise: Promise<AuditSigner | undefined> | undefined;
/** The last Secure Enclave signing failure, until a signature succeeds again. */
let lastSignFailure: string | undefined;

/**
 * Where appended entries get their key: the owning Host over the agent's private pipe (set by the
 * protocol server). Without a provider (the plain CLI) entries are chained but unsigned.
 */
export function setAuditSigningKeyProvider(provider: AuditSigningKeyProvider | undefined): void {
  signingKeyProvider = provider;
  signerPromise = undefined;
  lastSignFailure = undefined;
}

type AuditHeadListener = (head: AuditHead) => void;
let headListener: AuditHeadListener | undefined;

/**
 * Called after each signed append with the new head (set by the protocol server, which reports it
 * to the owning Host as the log's trust anchor).
 */
export function setAuditHeadListener(listener: AuditHeadListener | undefined): void {
  headListener = listener;
}

export function notifyAuditHead(head: AuditHead | undefined): void {
  if (!head || !headListener) return;
  try {
    headListener(head);
  } catch {
    // The anchor is best effort; the entry is already stored.
  }
}

/** The current signer; a missing key is asked for again on the next append. */
export function currentAuditSigner(): Promise<AuditSigner | undefined> {
  const provider = signingKeyProvider;
  if (!provider) return Promise.resolve(undefined);
  signerPromise ??= provider()
    .then((key) => (key ? toAuditSigner(key) : undefined))
    .catch(() => undefined)
    .then((signer) => {
      if (!signer) signerPromise = undefined;
      return signer;
    });
  return signerPromise;
}

export function recordAuditSignResult(failure: string | undefined): void {
  lastSignFailure = failure;
}

/** How new entries are signed on this machine (never silent about a fallback or a failure). */
export async function auditSigningInfo(): Promise<AuditSigningInfo> {
  const signer = await currentAuditSigner();
  if (!signer) return { retiredKeys: [] };
  const notice = signer.kind === "local" ? signer.notice : (lastSignFailure ?? signer.notice);
  return {
    backend: signer.backend as AuditSigningBackend,
    key: { keyId: signer.keyId, publicKeyDer: signer.publicKeyDer },
    retiredKeys: signer.retiredKeys,
    ...(notice ? { notice } : {}),
  };
}

const MAX_LIST = 1_000;

type Row = {
  seq: number;
  time: number;
  session_id: string;
  workspace_path: string | null;
  workspace_identity: string | null;
  remote_session_id: string | null;
  kind: string;
  tool_name: string;
  tool_call_id: string;
  outcome: string;
  input_digest: string | null;
  prev_hash: string;
  hash: string;
  key_id: string | null;
  signature: string | null;
};

/** The bytes the hash covers: the previous hash and every field except the hash and signature. */
export function auditEntryHash(prevHash: string, entry: Omit<AuditEntry, "hash" | "signature" | "prevHash">): string {
  const fields = [
    entry.seq,
    entry.time,
    entry.sessionId,
    entry.workspacePath ?? null,
    entry.workspaceIdentity ?? null,
    entry.remoteSessionId ?? null,
    entry.kind,
    entry.toolName,
    entry.toolCallId,
    entry.outcome,
    entry.inputDigest ?? null,
    entry.keyId ?? null,
  ];
  return createHash("sha256").update(`${prevHash}\n${JSON.stringify(fields)}`).digest("hex");
}

/** Key id of a public key: the first 16 hex characters of SHA-256 of its SPKI DER. */
export function auditKeyId(publicKeyDer: Uint8Array): string {
  return createHash("sha256").update(publicKeyDer).digest("hex").slice(0, 16);
}

export function auditPublicKeyDer(privateKeyDer: Uint8Array): Uint8Array {
  const privateKey = createPrivateKey({ key: Buffer.from(privateKeyDer), format: "der", type: "pkcs8" });
  return createPublicKey(privateKey).export({ format: "der", type: "spki" });
}

/** Verifies an entry signature: pure Ed25519, or ECDSA P-256 with SHA-256, by the key's type. */
export function verifyAuditEntrySignature(publicKey: KeyObject, hashHex: string, signatureBase64: string): boolean {
  const algorithm = publicKey.asymmetricKeyType === "ed25519" ? null : publicKey.asymmetricKeyType === "ec" ? "sha256" : undefined;
  if (algorithm === undefined) return false;
  try {
    return verify(algorithm, Buffer.from(hashHex, "hex"), publicKey, Buffer.from(signatureBase64, "base64"));
  } catch {
    return false;
  }
}

function toEntry(row: Row): AuditEntry {
  return {
    seq: row.seq,
    time: row.time,
    sessionId: row.session_id,
    ...(row.workspace_path ? { workspacePath: row.workspace_path } : {}),
    ...(row.workspace_identity ? { workspaceIdentity: row.workspace_identity } : {}),
    ...(row.remote_session_id ? { remoteSessionId: row.remote_session_id } : {}),
    kind: row.kind as AuditEntry["kind"],
    toolName: row.tool_name,
    toolCallId: row.tool_call_id,
    outcome: row.outcome as AuditEntry["outcome"],
    ...(row.input_digest ? { inputDigest: row.input_digest } : {}),
    prevHash: row.prev_hash,
    hash: row.hash,
    ...(row.key_id ? { keyId: row.key_id } : {}),
    ...(row.signature ? { signature: row.signature } : {}),
  };
}

function insertEntry(
  db: DatabaseSync,
  input: AuditEntryInput,
  seq: number,
  prevHash: string,
  hash: string,
  keyId: string | null,
  signature: string | null,
): void {
  db.prepare(
    `insert into audit_log (seq, time, session_id, workspace_path, workspace_identity, remote_session_id,
       kind, tool_name, tool_call_id, outcome, input_digest, prev_hash, hash, key_id, signature)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    seq,
    input.time,
    input.sessionId,
    input.workspacePath ?? null,
    input.workspaceIdentity ?? null,
    input.remoteSessionId ?? null,
    input.kind,
    input.toolName,
    input.toolCallId,
    input.outcome,
    input.inputDigest ?? null,
    prevHash,
    hash,
    keyId,
    signature,
  );
}

function readHead(db: DatabaseSync): { seq: number; hash: string } {
  const last = db.prepare("select seq, hash from audit_log order by seq desc limit 1").get() as
    | { seq: number; hash: string }
    | undefined;
  return { seq: last?.seq ?? 0, hash: last?.hash ?? AUDIT_GENESIS_HASH };
}

/** An entry hashed against the current head, to be signed outside any transaction. */
export interface PreparedAuditEntry {
  input: AuditEntryInput;
  seq: number;
  prevHash: string;
  hash: string;
  keyId: string;
}

export function prepareAuditEntry(db: DatabaseSync, input: AuditEntryInput, keyId: string): PreparedAuditEntry {
  const head = readHead(db);
  const seq = head.seq + 1;
  return { input, seq, prevHash: head.hash, keyId, hash: auditEntryHash(head.hash, { ...input, seq, keyId }) };
}

/**
 * Inserts a prepared entry with its signature when the head has not moved since it was prepared;
 * returns the new head, or undefined when another process appended meanwhile (prepare again).
 */
export function commitPreparedAuditEntry(
  db: DatabaseSync,
  prepared: PreparedAuditEntry,
  signature: Uint8Array,
): AuditHead | undefined {
  db.exec("begin immediate");
  try {
    const head = readHead(db);
    if (head.seq !== prepared.seq - 1 || head.hash !== prepared.prevHash) {
      db.exec("rollback");
      return undefined;
    }
    const encoded = Buffer.from(signature).toString("base64");
    insertEntry(db, prepared.input, prepared.seq, prepared.prevHash, prepared.hash, prepared.keyId, encoded);
    db.exec("commit");
    return { seq: prepared.seq, hash: prepared.hash, keyId: prepared.keyId, signature: encoded };
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

/** Appends one entry; returns the new head when it was signed. */
export function appendAuditEntry(
  db: DatabaseSync,
  input: AuditEntryInput,
  signingKey: { keyId: string; privateKey: KeyObject } | undefined,
): AuditHead | undefined {
  db.exec("begin immediate");
  try {
    const head = readHead(db);
    const seq = head.seq + 1;
    const prevHash = head.hash;
    const entry = { ...input, seq, ...(signingKey ? { keyId: signingKey.keyId } : {}) };
    const hash = auditEntryHash(prevHash, entry);
    const signature = signingKey
      ? sign(null, Buffer.from(hash, "hex"), signingKey.privateKey).toString("base64")
      : null;
    insertEntry(db, input, seq, prevHash, hash, signingKey?.keyId ?? null, signature);
    db.exec("commit");
    return signingKey && signature ? { seq, hash, keyId: signingKey.keyId, signature } : undefined;
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

export function listAuditEntries(db: DatabaseSync, query: AuditLogQuery = {}): AuditEntry[] {
  const where: string[] = [];
  const values: (string | number)[] = [];
  const add = (clause: string, value: string | number | undefined) => {
    if (value === undefined) return;
    where.push(clause);
    values.push(value);
  };
  add("seq < ?", query.beforeSeq);
  add("session_id = ?", query.sessionId);
  add("tool_name = ?", query.toolName);
  add("kind = ?", query.kind);
  add("outcome = ?", query.outcome);
  add("workspace_identity = ?", query.workspaceIdentity);
  add("time >= ?", query.since);
  const limit = Math.max(1, Math.min(MAX_LIST, query.limit ?? 200));
  const rows = db
    .prepare(
      `select * from audit_log ${where.length ? `where ${where.join(" and ")}` : ""} order by seq desc limit ${limit}`,
    )
    .all(...values) as Row[];
  return rows.map(toEntry);
}

/** At most this many problems are listed; `problemCount` counts all of them. */
export const AUDIT_VERIFY_MAX_PROBLEMS = 100;

/**
 * Recomputes the chain from the first entry: every hash must match, every entry must point at the
 * one before it, and every signature by a given key must verify. Without `strict`, a signature by a
 * key that was not given is counted, not trusted, and unsigned entries are counted. With `strict`
 * (a trusted key is given), an unsigned entry or one signed by another key fails: a program that
 * can write the database could otherwise strip or replace every signature and recompute the chain.
 *
 * Verification does not stop at the first problem: it reports every problem it finds (at most one
 * per entry), so an unsigned entry cannot hide a change further on. After a break it continues from
 * the entry's own `prevHash`, so each later entry is still checked on its own. `firstInvalidSeq` and
 * `problem` name the first one; `problems` lists them in order.
 */
export function verifyAuditLog(
  db: DatabaseSync,
  publicKeys: Record<string, Uint8Array>,
  options: AuditVerifyOptions = {},
): AuditVerifyResult {
  const strict = options.strict === true && Object.keys(publicKeys).length > 0;
  const rank = new Map((options.keyOrder ?? []).map((keyId, index) => [keyId, index]));
  let newestRank = -1;
  const keys = new Map<string, KeyObject>();
  for (const [keyId, der] of Object.entries(publicKeys)) {
    keys.set(keyId, createPublicKey({ key: Buffer.from(der), format: "der", type: "spki" }));
  }
  const result: AuditVerifyResult = { ok: true, checked: 0, signed: 0, unsigned: 0, unverifiedSignatures: 0 };
  const problems: { seq: number; problem: string }[] = [];
  let problemCount = 0;
  const report = (seq: number, problem: string) => {
    problemCount += 1;
    if (problems.length < AUDIT_VERIFY_MAX_PROBLEMS) problems.push({ seq, problem });
  };
  /** The entry's problem, if any (the first one found). */
  const check = (entry: AuditEntry, expectedSeq: number, prevHash: string): string | undefined => {
    if (entry.seq !== expectedSeq) {
      return entry.seq === expectedSeq + 1
        ? `Entry ${expectedSeq} is missing.`
        : entry.seq > expectedSeq
          ? `Entries ${expectedSeq} to ${entry.seq - 1} are missing.`
          : `Entry ${entry.seq} is out of order.`;
    }
    if (entry.prevHash !== prevHash) return "The entry does not follow the one before it.";
    if (auditEntryHash(entry.prevHash, entry) !== entry.hash) return "The entry was changed after it was written.";
    if (entry.signature && entry.keyId) {
      result.signed += 1;
      const key = keys.get(entry.keyId);
      if (!key) {
        if (strict) return `Entry ${entry.seq} is signed by another key (${entry.keyId}), not this machine's.`;
        result.unverifiedSignatures += 1;
        return undefined;
      }
      if (!verifyAuditEntrySignature(key, entry.hash, entry.signature)) return "The signature does not match the entry.";
      if (strict && rank.has(entry.keyId)) {
        const entryRank = rank.get(entry.keyId)!;
        if (entryRank < newestRank) {
          return `Entry ${entry.seq} is signed with a retired key (${entry.keyId}) after it was replaced by a newer key.`;
        }
        newestRank = entryRank;
      }
      return undefined;
    }
    if (entry.signature || entry.keyId) return "The entry has a partial signature.";
    result.unsigned += 1;
    if (strict) {
      return `Entry ${entry.seq} is not signed. It was written without this machine's Orvlet host (for example by the plain orvlet CLI), while its Secure Enclave key could not sign, or its signature was removed.`;
    }
    return undefined;
  };
  let prevHash = AUDIT_GENESIS_HASH;
  let expectedSeq = 1;
  for (const row of db.prepare("select * from audit_log order by seq asc").iterate() as Iterable<Row>) {
    const entry = toEntry(row);
    const problem = check(entry, expectedSeq, prevHash);
    if (problem) report(entry.seq, problem);
    result.checked += 1;
    if (options.anchorSeq === entry.seq) result.anchorHash = entry.hash;
    result.headSeq = entry.seq;
    result.headHash = entry.hash;
    prevHash = entry.hash;
    expectedSeq = Math.max(expectedSeq, entry.seq) + 1;
  }
  if (problemCount === 0) return result;
  return {
    ...result,
    ok: false,
    firstInvalidSeq: problems[0]!.seq,
    problem: problems[0]!.problem,
    problems,
    problemCount,
  };
}

/** Loads a signing key handed out by the Host: a software private key, or a hardware public key. */
export function toAuditSigner(key: AuditSigningKey): AuditSigner {
  const retiredKeys = (key.retiredKeys ?? []).filter((retired) => auditKeyId(retired.publicKeyDer) === retired.keyId);
  if (key.backend === "secure-enclave-p256") {
    const publicKey = createPublicKey({ key: Buffer.from(key.publicKeyDer), format: "der", type: "spki" });
    if (publicKey.asymmetricKeyType !== "ec" || publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      throw new Error("The Secure Enclave audit key is not a P-256 key.");
    }
    if (auditKeyId(key.publicKeyDer) !== key.keyId) throw new Error("The audit signing key does not match its key id.");
    return {
      kind: "remote",
      backend: "secure-enclave-p256",
      keyId: key.keyId,
      publicKeyDer: key.publicKeyDer,
      retiredKeys,
      ...(key.notice ? { notice: key.notice } : {}),
      sign: (hash) => key.sign(hash),
    };
  }
  const privateKey = createPrivateKey({ key: Buffer.from(key.privateKeyDer), format: "der", type: "pkcs8" });
  const publicKeyDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  if (auditKeyId(publicKeyDer) !== key.keyId) throw new Error("The audit signing key does not match its key id.");
  return {
    kind: "local",
    backend: "software-ed25519",
    keyId: key.keyId,
    privateKey,
    publicKeyDer,
    retiredKeys,
    ...(key.notice ? { notice: key.notice } : {}),
  };
}
