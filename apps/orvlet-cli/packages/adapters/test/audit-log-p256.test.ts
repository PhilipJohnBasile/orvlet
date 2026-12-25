// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/audit-log-p256.test.ts
// specs/audit-log-secure-enclave-v153.md: a real store file whose entries are signed by the owning
// Host's Secure Enclave P-256 key (here a software P-256 key stands in for the Host). Entries verify
// strictly; changed, removed, re-signed and retired-key entries fail; an append from another
// process between hashing and insert is retried; a signing failure keeps the entry unsigned, says
// why, and never falls back to another key.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AuditEntryInput, AuditHead } from "@orvlet/contracts";
import {
  appendAuditEntry,
  auditKeyId,
  setAuditHeadListener,
  setAuditSigningKeyProvider,
} from "../src/storage/session-store/repositories/audit-log.ts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";

function p256() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKeyDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { privateKey, publicKeyDer, keyId: auditKeyId(publicKeyDer) };
}

function ed25519() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const publicKeyDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { privateKey, publicKeyDer, keyId: auditKeyId(publicKeyDer) };
}

const entry = (index: number, extra: Partial<AuditEntryInput> = {}): AuditEntryInput => ({
  time: 1_000 + index,
  sessionId: "s",
  workspacePath: "/srv/app",
  workspaceIdentity: "ssh://build-host/srv/app",
  remoteSessionId: "remote-7",
  kind: index % 2 ? "execution" : "approval",
  toolName: "Bash",
  toolCallId: `c${index}`,
  outcome: index % 2 ? "completed" : "allowed",
  inputDigest: "a".repeat(64),
  ...extra,
});

/** The Host side: ECDSA P-256 over SHA-256 of the hash bytes, as the Secure Enclave helper signs. */
function hostSigner(key: { privateKey: KeyObject }, hooks: { before?: () => void; fail?: () => string | undefined } = {}) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    sign: async (hash: Uint8Array) => {
      calls += 1;
      hooks.before?.();
      const failure = hooks.fail?.();
      if (failure) throw new Error(failure);
      return sign("sha256", Buffer.from(hash), key.privateKey);
    },
  };
}

async function withStore(
  run: (context: { store: SqliteSessionStore; dbPath: string; heads: AuditHead[] }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audit-p256-"));
  const dbPath = join(dir, "db.sqlite");
  const heads: AuditHead[] = [];
  const store = await SqliteSessionStore.openStartup({ dbPath });
  setAuditHeadListener((head) => heads.push(head));
  try {
    await run({ store, dbPath, heads });
  } finally {
    setAuditSigningKeyProvider(undefined);
    setAuditHeadListener(undefined);
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function useHardwareKey(key: ReturnType<typeof p256>, signer: ReturnType<typeof hostSigner>, retired: ReturnType<typeof ed25519>[] = []) {
  setAuditSigningKeyProvider(async () => ({
    backend: "secure-enclave-p256",
    keyId: key.keyId,
    publicKeyDer: key.publicKeyDer,
    retiredKeys: retired.map((old) => ({ keyId: old.keyId, publicKeyDer: old.publicKeyDer })),
    sign: signer.sign,
  }));
}

test("Host-signed P-256 entries verify strictly and report P-256 heads", async () => {
  await withStore(async ({ store, heads }) => {
    const key = p256();
    const signer = hostSigner(key);
    useHardwareKey(key, signer);
    for (let index = 0; index < 4; index += 1) assert.equal(await store.appendAuditEntry(entry(index)), undefined);
    assert.equal(signer.calls, 4, "every entry is signed by the Host");
    const keys = await store.auditPublicKeys();
    assert.deepEqual(Object.keys(keys), [key.keyId]);
    const info = await store.auditSigningInfo();
    assert.equal(info.backend, "secure-enclave-p256");
    assert.equal(info.notice, undefined);
    const verified = await store.verifyAuditLog(keys, { strict: true, keyOrder: [key.keyId] });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(verified.signed, 4);
    assert.deepEqual(heads.map((head) => head.seq), [1, 2, 3, 4]);
    assert.ok(heads.every((head) => head.keyId === key.keyId && Buffer.from(head.signature, "base64")[0] === 0x30));
    const listed = await store.listAuditEntries({ limit: 10 });
    assert.deepEqual(listed.map((item) => [item.seq, item.kind, item.workspaceIdentity, item.remoteSessionId]).reverse(), [
      [1, "approval", "ssh://build-host/srv/app", "remote-7"],
      [2, "execution", "ssh://build-host/srv/app", "remote-7"],
      [3, "approval", "ssh://build-host/srv/app", "remote-7"],
      [4, "execution", "ssh://build-host/srv/app", "remote-7"],
    ]);
  });
});

test("changed, removed and re-signed P-256 entries fail strict verification", async () => {
  await withStore(async ({ store, dbPath }) => {
    const key = p256();
    useHardwareKey(key, hostSigner(key));
    for (let index = 0; index < 3; index += 1) await store.appendAuditEntry(entry(index));
    const keys = { [key.keyId]: key.publicKeyDer };
    const db = new DatabaseSync(dbPath);
    try {
      const original = db.prepare("select signature from audit_log where seq = 2").get() as { signature: string };
      db.prepare("update audit_log set outcome = 'denied' where seq = 2").run();
      const changed = await store.verifyAuditLog(keys, { strict: true });
      assert.equal(changed.ok, false);
      assert.equal(changed.firstInvalidSeq, 2);
      db.prepare("update audit_log set outcome = 'completed' where seq = 2").run();
      assert.equal((await store.verifyAuditLog(keys, { strict: true })).ok, true);

      // A valid P-256 signature by another key over the same hash does not pass as this key's.
      const other = p256();
      const row = db.prepare("select hash from audit_log where seq = 2").get() as { hash: string };
      const forged = sign("sha256", Buffer.from(row.hash, "hex"), other.privateKey).toString("base64");
      db.prepare("update audit_log set signature = ? where seq = 2").run(forged);
      const wrong = await store.verifyAuditLog(keys, { strict: true });
      assert.equal(wrong.ok, false);
      assert.match(wrong.problem ?? "", /signature does not match/u);
      db.prepare("update audit_log set signature = ? where seq = 2").run(original.signature);

      db.exec("delete from audit_log where seq = 2");
      const removed = await store.verifyAuditLog(keys, { strict: true });
      assert.equal(removed.ok, false);
      assert.equal(removed.firstInvalidSeq, 3);

      // A whole log re-signed with another P-256 key fails as signed by another key.
      db.exec("delete from audit_log");
      for (let index = 0; index < 2; index += 1) appendAuditEntry(db, entry(index), { keyId: other.keyId, privateKey: other.privateKey });
    } finally {
      db.close();
    }
    const resigned = await store.verifyAuditLog(keys, { strict: true });
    assert.equal(resigned.ok, false);
    assert.match(resigned.problem ?? "", /signed by another key/u);
  });
});

test("an append from another process while the Host signs is retried, keeping one linear chain", async () => {
  await withStore(async ({ store, dbPath }) => {
    const key = p256();
    let raced = false;
    const signer = hostSigner(key, {
      before: () => {
        if (raced) return;
        raced = true;
        // Another agent process appends between this entry's hash and its insert.
        const other = new DatabaseSync(dbPath);
        try {
          appendAuditEntry(other, entry(90, { sessionId: "other-process" }), undefined);
        } finally {
          other.close();
        }
      },
    });
    useHardwareKey(key, signer);
    await store.appendAuditEntry(entry(0));
    assert.equal(signer.calls, 2, "the entry was hashed and signed again against the new head");
    const listed = (await store.listAuditEntries({ limit: 10 })).reverse();
    assert.deepEqual(listed.map((item) => [item.seq, item.sessionId, Boolean(item.signature)]), [
      [1, "other-process", false],
      [2, "s", true],
    ]);
    const chain = await store.verifyAuditLog({ [key.keyId]: key.publicKeyDer });
    assert.equal(chain.ok, true, JSON.stringify(chain));
    assert.equal(chain.signed, 1);
    assert.equal(chain.unsigned, 1);
  });
});

test("a Secure Enclave signing failure keeps the entry unsigned, says why and uses no other key", async () => {
  await withStore(async ({ store, heads }) => {
    const key = p256();
    let failure: string | undefined = "Secure Enclave signing is unavailable on this host: helper failed. New entries are not signed.";
    useHardwareKey(key, hostSigner(key, { fail: () => failure }));
    const result = await store.appendAuditEntry(entry(0));
    assert.match((result as { unsignedReason?: string } | undefined)?.unsignedReason ?? "", /Secure Enclave signing is unavailable/u);
    const [stored] = await store.listAuditEntries({ limit: 1 });
    assert.equal(stored?.signature, undefined);
    assert.equal(stored?.keyId, undefined, "no fallback key signed it");
    assert.equal(heads.length, 0);
    const info = await store.auditSigningInfo();
    assert.equal(info.backend, "secure-enclave-p256");
    assert.match(info.notice ?? "", /New entries are not signed/u);
    const strict = await store.verifyAuditLog({ [key.keyId]: key.publicKeyDer }, { strict: true });
    assert.equal(strict.ok, false);
    assert.match(strict.problem ?? "", /not signed/u);

    failure = undefined;
    await store.appendAuditEntry(entry(1));
    assert.equal((await store.auditSigningInfo()).notice, undefined, "the notice clears once signing works again");
    assert.equal(heads.at(-1)?.seq, 2);
  });
});

test("after a rotation the retired Ed25519 key stays trusted only for entries before the new key", async () => {
  await withStore(async ({ store, dbPath }) => {
    const old = ed25519();
    setAuditSigningKeyProvider(async () => ({ keyId: old.keyId, privateKeyDer: old.privateKey.export({ format: "der", type: "pkcs8" }) }));
    await store.appendAuditEntry(entry(0));
    await store.appendAuditEntry(entry(1));
    const key = p256();
    useHardwareKey(key, hostSigner(key), [old]);
    await store.appendAuditEntry(entry(2));
    await store.appendAuditEntry(entry(3));
    const keys = await store.auditPublicKeys();
    assert.deepEqual(Object.keys(keys).sort(), [old.keyId, key.keyId].sort());
    const order = [old.keyId, key.keyId];
    const rotated = await store.verifyAuditLog(keys, { strict: true, keyOrder: order });
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    assert.equal(rotated.signed, 4);
    const info = await store.auditSigningInfo();
    assert.deepEqual(info.retiredKeys.map((retired) => retired.keyId), [old.keyId]);

    // A copy of the retired key cannot append after the rotation.
    const db = new DatabaseSync(dbPath);
    try {
      appendAuditEntry(db, entry(4), { keyId: old.keyId, privateKey: old.privateKey });
    } finally {
      db.close();
    }
    const late = await store.verifyAuditLog(keys, { strict: true, keyOrder: order });
    assert.equal(late.ok, false);
    assert.equal(late.firstInvalidSeq, 5);
    assert.match(late.problem ?? "", /retired key/u);
  });
});
