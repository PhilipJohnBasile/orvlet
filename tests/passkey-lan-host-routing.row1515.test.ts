// Row 1515 wave 4: the passkey operations route through the Host ↔ Main engine request surface
// to the real LAN sharing service (specs/passkey-shared-access-row1515.md, "Settings UI and Host
// routing"). A recovery code mints the session; WebAuthn ceremonies stay in
// tests/passkey-shared-access-row1515.test.ts.
// Run with: pnpm exec tsx --test tests/passkey-lan-host-routing.row1515.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostOrvletEngineRequestSchema, hostOrvletEngineResultSchema } from "../packages/shared/src/orvlet-engine.ts";
import { answerOrvletEngineRequest, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { createOrvletEngineLanSharing, type LanSharingMethod } from "../packages/desktop/src/main/orvletEngineLanSharing.ts";
import { PasskeySharedAccess } from "../packages/desktop/src/main/passkeySharedAccess.row1515.ts";

const encryption = {
  async encrypt(plaintext: string) {
    return Buffer.from(`sealed:${plaintext}`).toString("base64");
  },
  async decrypt(ciphertext: string) {
    return Buffer.from(ciphertext, "base64").toString("utf8").replace(/^sealed:/u, "");
  },
};

test("Host passkey operations reach the LAN passkey gate and Copy key carries the session token", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-passkey-host-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const sharing = createOrvletEngineLanSharing({
    engine: {
      async lanSharing(method: LanSharingMethod) {
        return { enabled: method === "lanSharingStart", address: "192.168.1.20", port: 47832, advertised: [], clients: [] };
      },
    },
    filePath: join(dir, "engine-lan-sharing.json"),
    encryption,
    passkey: new PasskeySharedAccess({
      filePath: join(dir, "passkey-shared-access.json"),
      encryption,
      rpId: "localhost",
      rpName: "Orvlet",
      origins: ["https://localhost"],
      profileId: "local-profile",
    }),
    networkInterfaces: () => ({ en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }] }),
    hostName: () => "test-mac",
    logger: { info: () => {}, warn: () => {} },
  });
  const supervisor = createOrvletEngineSupervisor({
    executablePath: null,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => {
      throw new Error("never started in this test");
    },
  });
  const ask = async (operation: string, extra: Record<string, unknown> = {}) => {
    const request = hostOrvletEngineRequestSchema.parse({
      type: "orvlet-engine-request",
      requestId: crypto.randomUUID(),
      operation,
      ...extra,
    });
    const result = await answerOrvletEngineRequest(supervisor, request, sharing);
    assert.ok(
      hostOrvletEngineResultSchema.safeParse({ type: "orvlet-engine-result", requestId: crypto.randomUUID(), ...result }).success,
      `${operation} answer matches the Host result schema`,
    );
    return result;
  };

  const status = await ask("lanPasskeyStatus");
  assert.equal(status.ok, true);
  assert.equal(status.lanPasskeyStatus?.enabled, false);

  const generated = await ask("lanPasskeyGenerateRecoveryCode");
  assert.ok(generated.lanPasskeyRecoveryCode);
  const code = generated.lanPasskeyRecoveryCode;

  const enabled = await ask("lanPasskeySetEnabled", { lanPasskeyEnabled: true });
  assert.equal(enabled.lanPasskeyStatus?.enabled, true);

  // Copy key without a session is refused while gating is on.
  const refused = await ask("lanSharingKey");
  assert.equal(refused.ok, false);
  assert.equal(refused.lanKey, undefined);

  const redeemed = await ask("lanPasskeyRedeemRecoveryCode", { lanPasskeyRecoveryCode: code });
  assert.ok(redeemed.lanPasskeySession?.sessionToken);
  const token = redeemed.lanPasskeySession.sessionToken;
  const sessionId = redeemed.lanPasskeySession.session.id;

  // The same code cannot mint a second session.
  assert.equal((await ask("lanPasskeyRedeemRecoveryCode", { lanPasskeyRecoveryCode: code })).ok, false);

  const key = await ask("lanSharingKey", { lanPasskeySessionToken: token });
  assert.match(key.lanKey ?? "", /^orvlet-lan-/u);

  // Revoking the session through the Host makes the token fail at once.
  const revoked = await ask("lanPasskeyRevokeSession", { lanPasskeySessionId: sessionId });
  assert.equal(revoked.ok, true);
  assert.equal((await ask("lanSharingKey", { lanPasskeySessionToken: token })).ok, false);

  // Missing arguments are refused, never guessed.
  assert.equal((await ask("lanPasskeyBeginRegistration")).ok, false);
  assert.equal((await ask("lanPasskeyRevokeCredential")).ok, false);

  // Without a sharing service the operations answer honestly.
  const unavailable = await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    operation: "lanPasskeyStatus",
  });
  assert.equal(unavailable.ok, false);
});
