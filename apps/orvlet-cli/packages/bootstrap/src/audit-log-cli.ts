// `orvlet audit list|verify` (specs/audit-log.md): read this machine's audit log from the session
// store without starting a model, a provider or a Host. The plain CLI has no signing key; a public
// key the user exported from Settings can be given to check signatures.
import { access, open } from "node:fs/promises";
import { createHash, createPublicKey, verify } from "node:crypto";
import { parseTaskBundle, taskBundleTranscriptDiffHash, taskBundleReceiptPayload, TASK_BUNDLE_MAX_FILE_BYTES } from "@orvlet/shared/task-bundle";
import { resolve } from "node:path";
import { createConfig } from "@orvlet/adapters/config";
import { auditKeyId, openStartupSqliteSessionStore, verifyAuditEntrySignature } from "@orvlet/adapters/storage";
import type { AuditEntry, AuditLogQuery, AuditVerifyResult } from "@orvlet/contracts";
import { getSessionDbPath } from "./app/session-store.js";

export interface LocalAuditLogOptions {
  workingDirectory: string;
  env?: Record<string, string | undefined>;
}

async function withStore<T>(
  options: LocalAuditLogOptions,
  empty: T,
  run: (store: ReturnType<typeof openStartupSqliteSessionStore>) => Promise<T>,
): Promise<T> {
  const workingDirectory = resolve(options.workingDirectory);
  const dbPath = getSessionDbPath(createConfig({ env: options.env, workingDirectory }), workingDirectory);
  try {
    await access(dbPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
    throw error;
  }
  const store = openStartupSqliteSessionStore({ dbPath, readOnly: true });
  try {
    return await run(store);
  } finally {
    store.close();
  }
}

export function listLocalAuditLog(options: LocalAuditLogOptions & { query?: AuditLogQuery }): Promise<AuditEntry[]> {
  return withStore(options, [], (store) => store.listAuditEntries(options.query));
}

/**
 * `publicKeyDer`: an SPKI DER key the user trusts (from Settings → Audit log → Copy public key);
 * `publicKeyDers`: several, oldest first (retired keys, then the active one), whose order strict
 * verification enforces.
 */
export function verifyLocalAuditLog(
  options: LocalAuditLogOptions & { publicKeyDer?: Uint8Array; publicKeyDers?: readonly Uint8Array[] },
): Promise<AuditVerifyResult & { keyId?: string }> {
  const ders = [...(options.publicKeyDers ?? []), ...(options.publicKeyDer ? [options.publicKeyDer] : [])];
  const keyOrder = ders.map((der) => auditKeyId(der));
  const publicKeys = Object.fromEntries(ders.map((der, index) => [keyOrder[index]!, der]));
  return withStore(
    options,
    { ok: true, checked: 0, signed: 0, unsigned: 0, unverifiedSignatures: 0 },
    async (store) => ({
      // With a trusted key every entry must be signed with one of them.
      ...(await store.verifyAuditLog(publicKeys, { strict: ders.length > 0, keyOrder })),
      ...(ders.length ? { keyId: keyOrder.at(-1)! } : {}),
    }),
  );
}

/** Offline verification reads only the selected bundle and the explicitly pinned public key. */
export async function verifyTaskBundleReceiptFile(options: { bundlePath: string; publicKeyDer?: Uint8Array }): Promise<{
  ok: boolean; problem?: string; keyId?: string; excerptEntries?: number;
}> {
  try {
    if (!options.publicKeyDer) return { ok: false, problem: "A pinned public key is required to verify a task bundle" };
    const file = await open(options.bundlePath, "r");
    let text: string;
    try {
      const bytes = Buffer.alloc(TASK_BUNDLE_MAX_FILE_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = await file.read(bytes, length, bytes.length - length, null);
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      if (length > TASK_BUNDLE_MAX_FILE_BYTES) return { ok: false, problem: "The task bundle exceeds the byte limit" };
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    } finally { await file.close(); }
    const parsed = parseTaskBundle(JSON.parse(text));
    if (!parsed.ok) return { ok: false, problem: parsed.error };
    const receipt = parsed.bundle.receipt;
    if (!receipt) return { ok: false, problem: "The task bundle has no signed receipt" };
    if (await taskBundleTranscriptDiffHash(parsed.bundle) !== receipt.transcriptDiffHash) {
      return { ok: false, problem: "The task bundle transcript and diff digest do not match the signed receipt" };
    }
    const publicKey = createPublicKey({ key: Buffer.from(options.publicKeyDer), format: "der", type: "spki" });
    const keyId = auditKeyId(options.publicKeyDer);
    // Ed25519 (software key) or ECDSA P-256 (Secure Enclave key, specs/audit-log-secure-enclave-v153.md).
    const p256 = publicKey.asymmetricKeyType === "ec" && publicKey.asymmetricKeyDetails?.namedCurve === "prime256v1";
    const keyFits = receipt.algorithm === "ed25519" ? publicKey.asymmetricKeyType === "ed25519" : p256;
    if (!keyFits || keyId !== receipt.keyId || receipt.auditExcerpt.some((entry) =>
      entry.keyId !== keyId || !verifyAuditEntrySignature(publicKey, entry.hash, entry.signature))) {
      return { ok: false, problem: "The audit excerpt does not verify with the pinned key" };
    }
    const payload = taskBundleReceiptPayload(receipt);
    const receiptSignature = Buffer.from(receipt.signature, "base64");
    const receiptOk = receipt.algorithm === "ed25519"
      ? verify(null, payload, publicKey, receiptSignature)
      : verify("sha256", createHash("sha256").update(payload).digest(), publicKey, receiptSignature);
    if (!receiptOk) {
      return { ok: false, problem: "The task bundle receipt signature does not verify" };
    }
    return { ok: true, keyId, excerptEntries: receipt.auditExcerpt.length };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}
