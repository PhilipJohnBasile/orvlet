// Run with: pnpm exec tsx --test tests/audit-log-secure-enclave-hardening.row1291.test.ts
//
// specs/audit-log-secure-enclave-v153.md (row 1291, verifier findings): Hosts of several windows
// that share one credential store agree on one Secure Enclave key (in one process and across
// processes through the key-creation lock), and a damaged hardware key record is replaced without
// losing the old public key and with a notice that says what happened.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL,
  AUDIT_SIGNING_KEY_CREDENTIAL,
  auditSigningKeyResponseSchema,
} from "../packages/shared/src/audit-log.ts";
import {
  auditSigningKeyFileLock,
  createAuditSigningKeyStore,
} from "../packages/services/src/audit/auditSigningKey.ts";
import {
  createSecureEnclaveAuditSigner,
  type SecureEnclaveHelperRequest,
  type SecureEnclaveHelperResponse,
} from "../packages/services/src/audit/secureEnclaveAuditSigner.ts";
import { createCredentialService } from "../packages/services/src/credential/credentialService.ts";

const SELF = fileURLToPath(import.meta.url);
const CHILD_ENV = "ORVLET_AUDIT_KEY_RACE_CHILD";

function memoryCredentials(delayMs = 0) {
  const values = new Map<string, string>();
  const wait = () => new Promise((resolve) => setTimeout(resolve, delayMs));
  return {
    values,
    load: async (key: string) => {
      await wait();
      return values.get(key) ?? null;
    },
    save: async (key: string, value: string) => {
      await wait();
      values.set(key, value);
    },
    delete: async (key: string) => {
      await wait();
      values.delete(key);
    },
  };
}

/** A stand-in Secure Enclave; `createDelayMs` widens the window in which two Hosts could race. */
function fakeHelper(options: { createDelayMs?: number; fail?: string } = {}) {
  const requests: SecureEnclaveHelperRequest[] = [];
  const enclave = new Map<string, KeyObject>();
  const x963 = (key: KeyObject) => {
    const jwk = createPublicKey(key).export({ format: "jwk" });
    return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64");
  };
  const run = async (request: SecureEnclaveHelperRequest): Promise<SecureEnclaveHelperResponse> => {
    requests.push(request);
    if (options.fail) return { ok: false, errorCode: options.fail };
    if (request.operation === "create") {
      await new Promise((resolve) => setTimeout(resolve, options.createDelayMs ?? 0));
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const blob = randomBytes(64).toString("base64");
      enclave.set(blob, privateKey);
      return { ok: true, backend: "secure-enclave-p256", operation: "create", publicKeyX963: x963(privateKey), keyBlob: blob };
    }
    return { ok: false, errorCode: "secure-key-unavailable" };
  };
  return { requests, signer: createSecureEnclaveAuditSigner("/fake/orvlet-audit-signing", run) };
}

/** A credential service on a real file, without OS encryption (values are stored as given). */
function fileCredentials(filePath: string) {
  return createCredentialService({
    filePath,
    cipherProvider: { encrypt: (value) => value, decrypt: (value) => value, needsMigration: () => false },
  });
}

// A child process standing in for another window's Host: it gets its key from the shared file.
if (process.env[CHILD_ENV]) {
  const filePath = process.env[CHILD_ENV];
  const store = createAuditSigningKeyStore(fileCredentials(filePath), {
    secureEnclave: fakeHelper({ createDelayMs: 150 }).signer,
    exclusive: auditSigningKeyFileLock(filePath),
  });
  const key = await store.get();
  process.stdout.write(`${JSON.stringify({ keyId: key.keyId, backend: key.backend })}\n`);
  process.exit(0);
}

function runChild(filePath: string): Promise<{ keyId: string; backend: string }> {
  return new Promise((resolve, reject) => {
    const execArgv = process.execArgv.filter((arg) => !arg.startsWith("--test"));
    const child = spawn(process.execPath, [...execArgv, SELF], {
      env: { ...process.env, [CHILD_ENV]: filePath },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("exit", (code) => {
      const line = out.trim().split("\n").at(-1) ?? "";
      if (code !== 0 || !line.startsWith("{")) reject(new Error(`child exited ${code}: ${err.slice(-2000)}`));
      else resolve(JSON.parse(line));
    });
  });
}

const storedKeyId = (raw: string | null | undefined) => (raw ? (JSON.parse(raw) as { keyId: string }).keyId : undefined);

test("two Hosts sharing one credential store create keys at the same moment and agree on one", async () => {
  const credentials = memoryCredentials(5);
  const a = fakeHelper({ createDelayMs: 50 });
  const b = fakeHelper({ createDelayMs: 80 });
  const hostA = createAuditSigningKeyStore(credentials, { secureEnclave: a.signer });
  const hostB = createAuditSigningKeyStore(credentials, { secureEnclave: b.signer });
  const [keyA, keyB] = await Promise.all([hostA.get(), hostB.get()]);
  const stored = storedKeyId(credentials.values.get(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL));
  assert.equal(keyA.keyId, keyB.keyId, "both Hosts use the same active key");
  assert.equal(stored, keyA.keyId, "the active key is the stored one");
  const creates = [...a.requests, ...b.requests].filter((request) => request.operation === "create");
  assert.equal(creates.length, 1, "the second Host adopts the stored key instead of creating its own");
});

test("Hosts in separate processes agree on one key through the key-creation lock", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audit-key-race-"));
  const filePath = join(dir, "credentials.json");
  try {
    const results = await Promise.all([runChild(filePath), runChild(filePath), runChild(filePath)]);
    const records = JSON.parse(await readFile(filePath, "utf-8")) as Record<string, string>;
    const stored = storedKeyId(records[AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL]);
    assert.ok(stored, "a hardware key record is stored");
    assert.deepEqual(
      results.map((result) => [result.backend, result.keyId]),
      results.map(() => ["secure-enclave-p256", stored]),
      "every process uses the stored key",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function storedHardwareRecord() {
  const credentials = memoryCredentials();
  const key = await createAuditSigningKeyStore(credentials, { secureEnclave: fakeHelper().signer }).get();
  const raw = credentials.values.get(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL)!;
  return { credentials, key, raw, record: JSON.parse(raw) as Record<string, unknown> };
}

const damagedBackups = (values: Map<string, string>) =>
  [...values.entries()].filter(([name]) => name.startsWith(`${AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL}:damaged:`));

test("a damaged hardware key record: the old public key stays trusted and the notice says so", async () => {
  const { credentials, key: old, record } = await storedHardwareRecord();
  // The key blob is lost; the public key is still readable.
  const damaged = JSON.stringify({ ...record, keyBlob: "" });
  credentials.values.set(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL, damaged);
  const replaced = await createAuditSigningKeyStore(credentials, { secureEnclave: fakeHelper().signer }).get();
  assert.equal(replaced.backend, "secure-enclave-p256");
  assert.notEqual(replaced.keyId, old.keyId);
  assert.deepEqual(replaced.retired.map((retired) => retired.keyId), [old.keyId], "the old public key is retired, not lost");
  assert.ok(Buffer.from(replaced.retired[0]!.publicKeyDer).equals(Buffer.from(old.publicKeyDer)));
  const notice = (replaced as { notice?: string }).notice ?? "";
  assert.match(notice, /record was damaged/u);
  assert.match(notice, new RegExp(old.keyId, "u"));
  assert.match(notice, /still verify/u);
  assert.doesNotMatch(notice, /not part of this installation|no usable Secure Enclave/u);
  assert.deepEqual(damagedBackups(credentials.values).map(([, value]) => value), [damaged], "the damaged record is kept");
  // The record is valid again: the next Host start uses the new key without a notice.
  const next = await createAuditSigningKeyStore(credentials, { secureEnclave: fakeHelper().signer }).get();
  assert.equal(next.keyId, replaced.keyId);
  assert.equal((next as { notice?: string }).notice, undefined);
  assert.deepEqual(next.retired.map((retired) => retired.keyId), [old.keyId]);
  // The agent's key answer can carry the notice with public material only.
  assert.equal(
    auditSigningKeyResponseSchema.safeParse({
      ok: true,
      backend: "secure-enclave-p256",
      keyId: replaced.keyId,
      publicKey: Buffer.from(replaced.publicKeyDer).toString("base64"),
      notice,
    }).success,
    true,
  );
});

test("an unreadable hardware key record is kept and the notice says older entries cannot be verified", async () => {
  const { credentials } = await storedHardwareRecord();
  credentials.values.set(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL, "{not json");
  const replaced = await createAuditSigningKeyStore(credentials, { secureEnclave: fakeHelper().signer }).get();
  assert.equal(replaced.backend, "secure-enclave-p256");
  assert.deepEqual(replaced.retired, []);
  assert.match((replaced as { notice?: string }).notice ?? "", /could not be read.*no longer verify/u);
  assert.deepEqual(damagedBackups(credentials.values).map(([, value]) => value), ["{not json"]);
});

test("a damaged record while the helper fails: software fallback that says why and keeps the old public key", async () => {
  const { credentials, key: old, record } = await storedHardwareRecord();
  const damaged = JSON.stringify({ ...record, keyBlob: 7 });
  credentials.values.set(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL, damaged);
  const fallback = await createAuditSigningKeyStore(credentials, {
    secureEnclave: fakeHelper({ fail: "hardware-unavailable" }).signer,
  }).get();
  assert.equal(fallback.backend, "software-ed25519");
  assert.deepEqual(fallback.retired.map((retired) => retired.keyId), [old.keyId]);
  const notice = (fallback as { notice?: string }).notice ?? "";
  assert.match(notice, /record was damaged/u);
  assert.match(notice, /no usable Secure Enclave/u);
  assert.equal(credentials.values.get(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL), damaged, "the damaged record is not overwritten");
  assert.ok(credentials.values.has(AUDIT_SIGNING_KEY_CREDENTIAL));
  // Once the Secure Enclave works again the software key is retired after the old hardware key.
  const recovered = await createAuditSigningKeyStore(credentials, { secureEnclave: fakeHelper().signer }).get();
  assert.equal(recovered.backend, "secure-enclave-p256");
  assert.deepEqual(recovered.retired.map((retired) => retired.keyId), [old.keyId, fallback.keyId]);
  assert.equal(credentials.values.has(AUDIT_SIGNING_KEY_CREDENTIAL), false);
});
