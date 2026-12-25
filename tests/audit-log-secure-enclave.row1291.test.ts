// Run with: pnpm exec tsx --test tests/audit-log-secure-enclave.row1291.test.ts
// Real Secure Enclave (no prompt; build the helper first with
// `pnpm --filter @orvlet/desktop prepare:audit-signing`):
//   ORVLET_AUDIT_SECURE_ENCLAVE_REAL=1 pnpm exec tsx --test tests/audit-log-secure-enclave.row1291.test.ts
//
// specs/audit-log-secure-enclave-v153.md (row 1291): the Host's audit key store with a fake helper
// (creation, rotation from a software key, fallback with a notice, refusal without fallback, the
// anchor) and, end to end, an agent session store whose approval and execution entries are signed
// by the Host's Secure Enclave key and verified strictly.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  AUDIT_ANCHOR_CREDENTIAL,
  AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL,
  AUDIT_SIGNING_KEY_CREDENTIAL,
  auditSigningKeyResponseSchema,
  auditSignHashParamsSchema,
} from "../packages/shared/src/audit-log.ts";
import {
  auditKeyIdOf,
  createAuditAnchorStore,
  createAuditSigningKeyStore,
  verifyAuditSignature,
  type AuditSigningKeyStore,
} from "../packages/services/src/audit/auditSigningKey.ts";
import {
  createSecureEnclaveAuditSigner,
  type SecureEnclaveHelperRequest,
  type SecureEnclaveHelperResponse,
} from "../packages/services/src/audit/secureEnclaveAuditSigner.ts";
import {
  setAuditHeadListener,
  setAuditSigningKeyProvider,
} from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/repositories/audit-log.ts";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";
import type { AuditHead } from "../apps/orvlet-cli/packages/contracts/src/interfaces/audit-log.port.ts";

const REAL_HELPER = resolve(import.meta.dirname, "../packages/desktop/resources/audit-signing/orvlet-audit-signing");
const realSkip =
  process.env.ORVLET_AUDIT_SECURE_ENCLAVE_REAL !== "1"
    ? "set ORVLET_AUDIT_SECURE_ENCLAVE_REAL=1 to use the real Secure Enclave"
    : process.platform !== "darwin"
      ? "macOS only"
      : existsSync(REAL_HELPER)
        ? false
        : "build the helper first (prepare:audit-signing)";

function memoryCredentials() {
  const values = new Map<string, string>();
  return {
    values,
    load: async (key: string) => values.get(key) ?? null,
    save: async (key: string, value: string) => {
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
  };
}

/** A stand-in for the Secure Enclave: blobs map to P-256 keys the "enclave" never returns. */
function fakeHelper(mode: { fail?: string } = {}) {
  const enclave = new Map<string, KeyObject>();
  const requests: SecureEnclaveHelperRequest[] = [];
  const x963 = (key: KeyObject) => {
    const jwk = createPublicKey(key).export({ format: "jwk" });
    return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64");
  };
  const run = async (request: SecureEnclaveHelperRequest): Promise<SecureEnclaveHelperResponse> => {
    requests.push(request);
    if (mode.fail) return { ok: false, errorCode: mode.fail };
    if (request.operation === "create") {
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const blob = randomBytes(64).toString("base64");
      enclave.set(blob, privateKey);
      return { ok: true, backend: "secure-enclave-p256", operation: "create", publicKeyX963: x963(privateKey), keyBlob: blob };
    }
    const key = enclave.get(request.keyBlob);
    if (!key) return { ok: false, errorCode: "secure-key-unavailable" };
    const signature = sign("sha256", Buffer.from(request.hashHex, "hex"), key).toString("base64");
    return { ok: true, backend: "secure-enclave-p256", operation: "sign", publicKeyX963: x963(key), signature };
  };
  return { requests, mode, signer: createSecureEnclaveAuditSigner("/fake/orvlet-audit-signing", run) };
}

const hash = (text: string) => createHash("sha256").update(text).digest();

test("a Secure Enclave key is created; the Host signs and agents get only public material", async () => {
  const credentials = memoryCredentials();
  const helper = fakeHelper();
  const store = createAuditSigningKeyStore(credentials, { secureEnclave: helper.signer });
  const key = await store.get();
  assert.equal(key.backend, "secure-enclave-p256");
  assert.ok(!("privateKeyDer" in key), "no private key material is handed out");
  assert.equal(key.keyId, auditKeyIdOf(key.publicKeyDer));
  assert.equal(credentials.values.has(AUDIT_SIGNING_KEY_CREDENTIAL), false, "no software key was created");
  const record = JSON.parse(credentials.values.get(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL)!);
  assert.equal(record.backend, "secure-enclave-p256");
  assert.equal(record.keyId, key.keyId);
  const digest = hash("entry");
  const signature = await store.sign(key.keyId, digest);
  assert.equal(verifyAuditSignature(key.publicKeyDer, digest.toString("hex"), Buffer.from(signature).toString("base64")), true);
  assert.equal((await store.get()).keyId, key.keyId, "the same key is used again");
  assert.equal(helper.requests.filter((request) => request.operation === "create").length, 1);

  await assert.rejects(store.sign("0".repeat(16), digest), /not this host's active audit key/u);
  await assert.rejects(store.sign(key.keyId, Buffer.alloc(31)), /32 bytes/u);
  assert.equal(auditSignHashParamsSchema.safeParse({ requestId: "r", keyId: key.keyId, hash: "zz" }).success, false);
  // The wire answer for a hardware key carries a public key only.
  assert.equal(
    auditSigningKeyResponseSchema.safeParse({
      ok: true,
      backend: "secure-enclave-p256",
      keyId: key.keyId,
      publicKey: Buffer.from(key.publicKeyDer).toString("base64"),
      privateKey: "x".repeat(60),
    }).success,
    false,
  );
});

test("an existing software key is rotated out: its public key stays trusted, its private key is deleted", async () => {
  const credentials = memoryCredentials();
  const software = await createAuditSigningKeyStore(credentials, { secureEnclaveMissingReason: "not yet" }).get();
  assert.equal(software.backend, "software-ed25519");
  assert.equal(credentials.values.has(AUDIT_SIGNING_KEY_CREDENTIAL), true);
  const rotated = await createAuditSigningKeyStore(credentials, { secureEnclave: fakeHelper().signer }).get();
  assert.equal(rotated.backend, "secure-enclave-p256");
  assert.deepEqual(rotated.retired.map((key) => key.keyId), [software.keyId]);
  assert.ok(Buffer.from(rotated.retired[0]!.publicKeyDer).equals(Buffer.from(software.publicKeyDer)));
  assert.equal(credentials.values.has(AUDIT_SIGNING_KEY_CREDENTIAL), false, "the retired private key is gone");
});

test("without a usable Secure Enclave the software key is used and the reason is reported", async () => {
  const missing = await createAuditSigningKeyStore(memoryCredentials()).get();
  assert.equal(missing.backend, "software-ed25519");
  assert.match((missing as { notice?: string }).notice ?? "", /not part of this installation/u);

  // The real spawn path: an absent helper file.
  const absent = await createAuditSigningKeyStore(memoryCredentials(), {
    secureEnclave: createSecureEnclaveAuditSigner(join(tmpdir(), "orvlet-no-such-helper", "orvlet-audit-signing")),
  }).get();
  assert.equal(absent.backend, "software-ed25519");
  assert.match((absent as { notice?: string }).notice ?? "", /not part of this installation/u);

  const noEnclave = await createAuditSigningKeyStore(memoryCredentials(), {
    secureEnclave: fakeHelper({ fail: "hardware-unavailable" }).signer,
  }).get();
  assert.equal(noEnclave.backend, "software-ed25519");
  assert.match((noEnclave as { notice?: string }).notice ?? "", /no usable Secure Enclave/u);
});

test("with a stored Secure Enclave key a failing helper refuses to sign and no software key appears", async () => {
  const credentials = memoryCredentials();
  const created = await createAuditSigningKeyStore(credentials, { secureEnclave: fakeHelper().signer }).get();
  const failing = fakeHelper({ fail: "signing-unavailable" });
  const store = createAuditSigningKeyStore(credentials, { secureEnclave: failing.signer });
  const key = await store.get();
  assert.equal(key.backend, "secure-enclave-p256");
  assert.equal(key.keyId, created.keyId, "the stored key stays active");
  await assert.rejects(store.sign(key.keyId, hash("x")), /Secure Enclave signing is unavailable on this host.*New entries are not signed/u);
  const withoutHelper = createAuditSigningKeyStore(credentials);
  assert.equal((await withoutHelper.get()).backend, "secure-enclave-p256", "a missing helper does not downgrade either");
  await assert.rejects(withoutHelper.sign(key.keyId, hash("x")), /Secure Enclave signing is unavailable/u);
  assert.equal(credentials.values.has(AUDIT_SIGNING_KEY_CREDENTIAL), false);
  assert.equal(failing.requests.some((request) => request.operation === "create"), false, "no replacement key");
});

test("the anchor accepts P-256 heads and keeps an anchor signed by a retired key", async () => {
  const credentials = memoryCredentials();
  const softwareStore = createAuditSigningKeyStore(credentials, { secureEnclaveMissingReason: "not yet" });
  const software = await softwareStore.get();
  const softwareHead = {
    seq: 3,
    hash: hash("three").toString("hex"),
    keyId: software.keyId,
    signature: sign(null, hash("three"), createPrivateKey({ key: Buffer.from((software as { privateKeyDer: Uint8Array }).privateKeyDer), format: "der", type: "pkcs8" })).toString("base64"),
  };
  assert.equal(await createAuditAnchorStore(credentials, softwareStore).record(softwareHead), true);

  const store = createAuditSigningKeyStore(credentials, { secureEnclave: fakeHelper().signer });
  const anchor = createAuditAnchorStore(credentials, store);
  assert.equal((await anchor.get())?.seq, 3, "the retired key's anchor stays valid after the rotation");
  const key = await store.get();
  const p256Head = async (seq: number) => {
    const digest = hash(`entry ${seq}`);
    return { seq, hash: digest.toString("hex"), keyId: key.keyId, signature: Buffer.from(await store.sign(key.keyId, digest)).toString("base64") };
  };
  assert.equal(await anchor.record(await p256Head(4)), true);
  assert.equal((await anchor.get())?.seq, 4);
  assert.equal(await anchor.record(await p256Head(2)), true);
  assert.equal((await anchor.get())?.seq, 4, "an older head does not move the anchor back");
  assert.equal(await anchor.record(softwareHead), false, "a head signed by the retired key is not newly recorded");
  assert.equal(await anchor.record({ ...(await p256Head(9)), hash: "f".repeat(64) }), false);
  assert.ok(credentials.values.has(AUDIT_ANCHOR_CREDENTIAL));
});

/** The agent's session store, signing through the Host store, as the protocol provider wires it. */
async function signChain(store: AuditSigningKeyStore) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audit-enclave-"));
  const dbPath = join(dir, "db.sqlite");
  const heads: AuditHead[] = [];
  const session = await SqliteSessionStore.openStartup({ dbPath });
  const key = await store.get();
  assert.equal(key.backend, "secure-enclave-p256");
  setAuditSigningKeyProvider(async () => ({
    backend: "secure-enclave-p256",
    keyId: key.keyId,
    publicKeyDer: key.publicKeyDer,
    retiredKeys: key.retired.map((retired) => ({ keyId: retired.keyId, publicKeyDer: retired.publicKeyDer })),
    sign: (digest) => store.sign(key.keyId, digest),
  }));
  setAuditHeadListener((head) => heads.push(head));
  const base = {
    sessionId: "sess_row1291",
    workspacePath: "/Users/example/project",
    workspaceIdentity: "/Users/example/project",
    toolName: "Bash",
    toolCallId: "call_1",
    inputDigest: createHash("sha256").update(JSON.stringify({ command: "echo audited" })).digest("hex"),
  };
  const results = [
    await session.appendAuditEntry({ ...base, time: 1_790_000_000_001, kind: "approval", outcome: "allowed" }),
    await session.appendAuditEntry({ ...base, time: 1_790_000_000_002, kind: "execution", outcome: "completed" }),
    await session.appendAuditEntry({ ...base, toolCallId: "call_2", time: 1_790_000_000_003, kind: "approval", outcome: "denied" }),
  ];
  const keys = await session.auditPublicKeys();
  const order = [...key.retired.map((retired) => retired.keyId), key.keyId];
  const verified = await session.verifyAuditLog(keys, { strict: true, keyOrder: order });
  const entries = (await session.listAuditEntries({ limit: 10 })).reverse();
  const info = await session.auditSigningInfo();
  return {
    dir,
    dbPath,
    session,
    heads,
    key,
    keys,
    order,
    results,
    verified,
    entries,
    info,
    async close() {
      setAuditSigningKeyProvider(undefined);
      setAuditHeadListener(undefined);
      session.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("end to end with a fake Enclave: approval and execution entries are Host-signed and verify strictly", async () => {
  const credentials = memoryCredentials();
  await createAuditSigningKeyStore(credentials, { secureEnclaveMissingReason: "not yet" }).get();
  const chain = await signChain(createAuditSigningKeyStore(credentials, { secureEnclave: fakeHelper().signer }));
  try {
    assert.deepEqual(chain.results, [undefined, undefined, undefined]);
    assert.equal(chain.verified.ok, true, JSON.stringify(chain.verified));
    assert.equal(chain.verified.signed, 3);
    assert.equal(chain.info.backend, "secure-enclave-p256");
    assert.equal(chain.info.retiredKeys.length, 1);
    assert.deepEqual(chain.heads.map((head) => head.seq), [1, 2, 3]);
    const anchor = createAuditAnchorStore(credentials, createAuditSigningKeyStore(credentials, { secureEnclave: fakeHelper().signer }));
    assert.equal(await anchor.record(chain.heads.at(-1)!), true);
  } finally {
    await chain.close();
  }
});

test("real Secure Enclave: a non-exportable P-256 key signs an audit chain that verifies strictly", { skip: realSkip, timeout: 60_000 }, async () => {
  const credentials = memoryCredentials();
  const started = Date.now();
  const store = createAuditSigningKeyStore(credentials, { secureEnclave: createSecureEnclaveAuditSigner(REAL_HELPER) });
  const chain = await signChain(store);
  try {
    assert.deepEqual(chain.results, [undefined, undefined, undefined], "every entry was signed");
    assert.equal(chain.verified.ok, true, JSON.stringify(chain.verified));
    assert.equal(chain.verified.signed, 3);
    assert.equal(chain.verified.unsigned, 0);
    assert.equal(chain.info.backend, "secure-enclave-p256");
    assert.equal(chain.info.notice, undefined);
    for (const entry of chain.entries) {
      assert.equal(entry.keyId, chain.key.keyId);
      assert.equal(Buffer.from(entry.signature!, "base64")[0], 0x30, "DER ECDSA signature");
    }
    // The stored blob is not a private key: software cannot load it as one.
    const record = JSON.parse(credentials.values.get(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL)!);
    const blob = Buffer.from(record.keyBlob, "base64");
    for (const attempt of [
      () => createPrivateKey({ key: blob, format: "der", type: "pkcs8" }),
      () => createPrivateKey({ key: blob, format: "der", type: "sec1" }),
    ]) {
      assert.throws(attempt);
    }
    const anchor = createAuditAnchorStore(credentials, store);
    assert.equal(await anchor.record(chain.heads.at(-1)!), true);
    assert.equal((await anchor.get())?.seq, 3);

    // A changed entry fails.
    const db = new DatabaseSync(chain.dbPath);
    try {
      db.prepare("update audit_log set outcome = 'allowed' where seq = 3").run();
    } finally {
      db.close();
    }
    const tampered = await chain.session.verifyAuditLog(chain.keys, { strict: true, keyOrder: chain.order });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.firstInvalidSeq, 3);

    const receiptPath = process.env.ORVLET_AUDIT_SECURE_ENCLAVE_RECEIPT;
    if (receiptPath) {
      await writeFile(
        receiptPath,
        `${JSON.stringify(
          {
            helper: "packages/desktop/resources/audit-signing/orvlet-audit-signing",
            backend: chain.info.backend,
            keyId: chain.key.keyId,
            publicKey: Buffer.from(chain.key.publicKeyDer).toString("base64"),
            keyBlobBytes: blob.length,
            entries: chain.entries.map((entry) => ({ seq: entry.seq, kind: entry.kind, outcome: entry.outcome, hash: entry.hash, keyId: entry.keyId, signature: entry.signature })),
            strictVerify: chain.verified,
            tamperedVerify: { ok: tampered.ok, firstInvalidSeq: tampered.firstInvalidSeq, problem: tampered.problem },
            anchorSeq: (await anchor.get())?.seq,
            elapsedMs: Date.now() - started,
          },
          null,
          2,
        )}\n`,
      );
    }
  } finally {
    await chain.close();
  }
});
