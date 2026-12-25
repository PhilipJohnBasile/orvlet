import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import test from "node:test";
import {
  createSecureEnclaveAuditSigner,
  SecureEnclaveHelperUnavailableError,
  SecureEnclaveUnavailableError,
  type SecureEnclaveHelperRequest,
  type SecureEnclaveHelperResponse,
} from "../src/audit/secureEnclaveAuditSigner.js";

// The signer API is createKey() + sign(key, hash) (row 1291, specs/audit-log-secure-enclave-v153.md):
// the helper returns the public key and an opaque device-bound key blob, and every signature response
// names the public key it used.
function fakeEnclave() {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  const publicKeyX963 = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x ?? "", "base64url"),
    Buffer.from(jwk.y ?? "", "base64url"),
  ]).toString("base64");
  const keyBlob = Buffer.alloc(32, 9).toString("base64");
  return {
    publicKeyX963,
    run: async (request: SecureEnclaveHelperRequest): Promise<SecureEnclaveHelperResponse> => {
      if (request.operation === "create") {
        return { ok: true, backend: "secure-enclave-p256", operation: "create", publicKeyX963, keyBlob };
      }
      return {
        ok: true,
        backend: "secure-enclave-p256",
        operation: "sign",
        publicKeyX963,
        signature: sign("sha256", Buffer.from(request.hashHex, "hex"), pair.privateKey).toString("base64"),
      };
    },
  };
}

test("Secure Enclave audit signer returns only an SPKI public key and a matching P-256 signature", async () => {
  const enclave = fakeEnclave();
  const signer = createSecureEnclaveAuditSigner("/test/orvlet-audit-signing", enclave.run);
  const digest = Buffer.from("c".repeat(64), "hex");
  const key = await signer.createKey();
  const signature = await signer.sign(key, digest);

  assert.equal(signer.backend, "secure-enclave-p256");
  assert.deepEqual(Object.keys(key).sort(), ["keyBlob", "publicKeyDer"]);
  assert.ok(Buffer.from(key.publicKeyDer).length > 70);
  assert.ok(Buffer.from(signature).length >= 8);
  assert.ok(verify("sha256", digest, createPublicKey({ key: Buffer.from(key.publicKeyDer), format: "der", type: "spki" }), signature));
});

test("Secure Enclave audit signer rejects non-hardware backends and invalid signatures", async () => {
  const enclave = fakeEnclave();
  const wrongBackend = createSecureEnclaveAuditSigner("/test/orvlet-audit-signing", async () => ({
    ok: true,
    backend: "software-ed25519",
    operation: "create",
    publicKeyX963: enclave.publicKeyX963,
    keyBlob: Buffer.alloc(32, 9).toString("base64"),
  }) as unknown as SecureEnclaveHelperResponse);
  await assert.rejects(wrongBackend.createKey(), /did not create a key/u);

  const key = await createSecureEnclaveAuditSigner("/test/orvlet-audit-signing", enclave.run).createKey();
  const invalidSignature = createSecureEnclaveAuditSigner("/test/orvlet-audit-signing", async (request) => {
    if (request.operation === "create") return enclave.run(request);
    return {
      ok: true,
      backend: "secure-enclave-p256",
      operation: "sign",
      publicKeyX963: enclave.publicKeyX963,
      signature: Buffer.alloc(64, 7).toString("base64"),
    };
  });
  await assert.rejects(invalidSignature.sign(key, Buffer.alloc(32, 2)), /did not match its public key/u);

  const otherKey = createSecureEnclaveAuditSigner("/test/orvlet-audit-signing", fakeEnclave().run);
  await assert.rejects(otherKey.sign(key, Buffer.alloc(32, 2)), /different key/u);
});

test("Secure Enclave unavailable is distinct from signing failure and malformed hashes are not sent", async () => {
  let signRequests = 0;
  const unavailable = createSecureEnclaveAuditSigner("/test/orvlet-audit-signing", async () => ({
    ok: false,
    errorCode: "hardware-unavailable",
  }));
  await assert.rejects(unavailable.createKey(), SecureEnclaveUnavailableError);

  const failing = createSecureEnclaveAuditSigner("/test/orvlet-audit-signing", async () => ({
    ok: false,
    errorCode: "sign-failed",
  }));
  await assert.rejects(
    failing.createKey(),
    (error: unknown) => !(error instanceof SecureEnclaveUnavailableError) && /helper failed \(sign-failed\)/u.test(String(error)),
  );

  const enclave = fakeEnclave();
  const signer = createSecureEnclaveAuditSigner("/test/orvlet-audit-signing", async (request) => {
    if (request.operation === "sign") signRequests += 1;
    return enclave.run(request);
  });
  const key = await signer.createKey();
  await assert.rejects(signer.sign(key, Buffer.alloc(31)), /must be 32 bytes/u);
  assert.equal(signRequests, 0);
});

test("a missing native helper is explicitly distinguishable from a failed hardware signature", async () => {
  const signer = createSecureEnclaveAuditSigner("/private/tmp/orvlet-row-1291-missing-helper");
  await assert.rejects(signer.createKey(), SecureEnclaveHelperUnavailableError);
  const relative = createSecureEnclaveAuditSigner("orvlet-audit-signing");
  await assert.rejects(relative.createKey(), SecureEnclaveHelperUnavailableError);
});
