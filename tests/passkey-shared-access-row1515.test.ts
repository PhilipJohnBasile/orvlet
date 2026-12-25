// Run with: pnpm exec tsx --test tests/passkey-shared-access-row1515.test.ts
// Row 1515 (specs/passkey-shared-access-row1515.md): a local software (virtual) authenticator
// speaking real WebAuthn ceremonies — CBOR attestation, COSE ES256 key, authenticatorData,
// clientDataJSON, DER signatures — against the relying party in Main. Not a hardware key.
import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PasskeySharedAccess,
  type PasskeyAuthenticationOptions,
  type PasskeyRegistrationOptions,
} from "../packages/desktop/src/main/passkeySharedAccess.row1515.ts";

const RP_ID = "orvlet.local";
const ORIGIN = "https://orvlet.local";

// --- Minimal CBOR encoder for the virtual authenticator ---
type Encodable = number | string | Buffer | Map<number | string, Encodable>;
function head(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  const out = Buffer.alloc(3); out[0] = (major << 5) | 25; out.writeUInt16BE(value, 1); return out;
}
function encodeCbor(value: Encodable): Buffer {
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") { const bytes = Buffer.from(value, "utf8"); return Buffer.concat([head(3, bytes.length), bytes]); }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  const parts = [head(5, value.size)];
  for (const [key, entry] of value) parts.push(encodeCbor(key), encodeCbor(entry));
  return Buffer.concat(parts);
}

class VirtualAuthenticator {
  readonly credentialId = randomBytes(32);
  private readonly privateKey: KeyObject;
  private readonly x: Buffer;
  private readonly y: Buffer;
  signCount = 0;

  constructor() {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.privateKey = pair.privateKey;
    const jwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
    this.x = Buffer.from(jwk.x, "base64url");
    this.y = Buffer.from(jwk.y, "base64url");
  }

  private authenticatorData(attested: boolean): Buffer {
    const rpIdHash = createHash("sha256").update(RP_ID).digest();
    const flags = 0x01 | (attested ? 0x40 : 0);
    const counter = Buffer.alloc(4); counter.writeUInt32BE(this.signCount);
    if (!attested) return Buffer.concat([rpIdHash, Buffer.from([flags]), counter]);
    const credIdLength = Buffer.alloc(2); credIdLength.writeUInt16BE(this.credentialId.length);
    const cose = encodeCbor(new Map<number | string, Encodable>([[1, 2], [3, -7], [-1, 1], [-2, this.x], [-3, this.y]]));
    return Buffer.concat([rpIdHash, Buffer.from([flags]), counter, Buffer.alloc(16), credIdLength, this.credentialId, cose]);
  }

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }), "utf8");
  }

  createCredential(options: PasskeyRegistrationOptions) {
    const attestationObject = encodeCbor(new Map<string, Encodable>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", this.authenticatorData(true)],
    ]));
    return {
      credentialId: this.credentialId.toString("base64url"),
      clientDataJSON: this.clientData("webauthn.create", options.challenge).toString("base64url"),
      attestationObject: attestationObject.toString("base64url"),
    };
  }

  assert(options: PasskeyAuthenticationOptions, reuseCounter = false) {
    if (!reuseCounter) this.signCount += 1;
    const authData = this.authenticatorData(false);
    const clientData = this.clientData("webauthn.get", options.challenge);
    const signed = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
    const signer = createSign("SHA256"); signer.update(signed); signer.end();
    const signature = signer.sign({ key: this.privateKey, dsaEncoding: "der" });
    return {
      credentialId: this.credentialId.toString("base64url"),
      clientDataJSON: clientData.toString("base64url"),
      authenticatorData: authData.toString("base64url"),
      signature: signature.toString("base64url"),
    };
  }
}

function fakeEncryption() {
  return {
    async encrypt(plaintext: string) { return Buffer.from(`sealed:${plaintext}`).toString("base64"); },
    async decrypt(ciphertext: string) { return Buffer.from(ciphertext, "base64").toString("utf8").replace(/^sealed:/u, ""); },
  };
}

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-passkey-test-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  let now = 1_800_000_000_000;
  const filePath = join(dir, "passkey-shared-access.json");
  const access = new PasskeySharedAccess({
    filePath, encryption: fakeEncryption(), rpId: RP_ID, rpName: "Orvlet on this Mac",
    origins: [ORIGIN], profileId: "local-profile", now: () => now, sessionTtlMs: 60_000,
  });
  await access.load();
  return { access, filePath, advance: (ms: number) => { now += ms; } };
}

test("gating off (default) allows without any credential; on requires an enrolled passkey session", async (t) => {
  const { access } = await setup(t);
  assert.deepEqual(access.authorize(null), { allowed: true, reason: "gating-off" });
  await assert.rejects(() => access.setEnabled(true), /Enroll a passkey/u);
});

test("enroll, sign in, refuse unenrolled and cloned-counter assertions, list the session with expiry", async (t) => {
  const { access } = await setup(t);
  const authenticator = new VirtualAuthenticator();
  const stranger = new VirtualAuthenticator();

  const enrolled = await access.finishRegistration(authenticator.createCredential(access.beginRegistration("Test key")));
  assert.equal(enrolled.label, "Test key");
  await access.setEnabled(true);
  assert.equal(access.authorize(null).allowed, false);

  await assert.rejects(
    () => access.finishAuthentication(stranger.assert(access.beginAuthentication())),
    /not enrolled/u,
  );

  const { sessionToken, session } = await access.finishAuthentication(authenticator.assert(access.beginAuthentication()));
  assert.equal(access.authorize(sessionToken).allowed, true);
  assert.equal(access.listSessions().length, 1);
  assert.equal(access.listSessions()[0]!.expiresAt, session.expiresAt);
  assert.ok(session.expiresAt > session.createdAt);

  // A cloned authenticator replaying the same signature counter is refused.
  await assert.rejects(
    () => access.finishAuthentication(authenticator.assert(access.beginAuthentication(), true)),
    /replayed or cloned/u,
  );
});

test("expired sessions fail; revoking a session or its credential fails at once while a second credential still works", async (t) => {
  const { access, advance } = await setup(t);
  const first = new VirtualAuthenticator();
  const second = new VirtualAuthenticator();
  const firstCredential = await access.finishRegistration(first.createCredential(access.beginRegistration("First")));
  await access.finishRegistration(second.createCredential(access.beginRegistration("Second")));
  await access.setEnabled(true);

  const firstSignIn = await access.finishAuthentication(first.assert(access.beginAuthentication()));
  advance(61_000);
  assert.equal(access.authorize(firstSignIn.sessionToken).allowed, false, "expired session refused");

  const secondSignIn = await access.finishAuthentication(first.assert(access.beginAuthentication()));
  await access.revokeSession(secondSignIn.session.id);
  assert.equal(access.authorize(secondSignIn.sessionToken).allowed, false, "revoked session refused");

  const thirdSignIn = await access.finishAuthentication(first.assert(access.beginAuthentication()));
  await access.revokeCredential(firstCredential.id);
  assert.equal(access.authorize(thirdSignIn.sessionToken).allowed, false, "revoked credential's session refused");
  await assert.rejects(() => access.finishAuthentication(first.assert(access.beginAuthentication())), /not enrolled/u);

  // Recovery through the second enrolled credential.
  const recovered = await access.finishAuthentication(second.assert(access.beginAuthentication()));
  assert.equal(access.authorize(recovered.sessionToken).allowed, true);
});

test("the one-time recovery code works exactly once and is recorded in history; no plaintext secrets on disk", async (t) => {
  const { access, filePath } = await setup(t);
  const authenticator = new VirtualAuthenticator();
  await access.finishRegistration(authenticator.createCredential(access.beginRegistration("Key")));
  const code = await access.generateRecoveryCode();
  await access.setEnabled(true);

  const { sessionToken } = await access.redeemRecoveryCode(code);
  assert.equal(access.authorize(sessionToken).allowed, true);
  await assert.rejects(() => access.redeemRecoveryCode(code), /already used/u);
  assert.ok(access.history().some((entry) => entry.kind === "recovery-code-used"));

  const onDisk = await readFile(filePath, "utf8");
  assert.ok(!onDisk.includes(sessionToken), "session token never on disk");
  assert.ok(!onDisk.includes(code), "recovery code never on disk");
  // The sealed payload is opaque in the file (fake encryption here stands in for safeStorage);
  // the file itself carries only {version, sealed}.
  assert.deepEqual(Object.keys(JSON.parse(onDisk)).sort(), ["sealed", "version"]);
});
