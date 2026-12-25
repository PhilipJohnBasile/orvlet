// Row 1515 wiring: the engine LAN sharing surface gates start/revealKey on a passkey session
// only while passkey gating is on (specs/passkey-shared-access-row1515.md, "Wiring"). The
// WebAuthn ceremonies themselves are covered by tests/passkey-shared-access-row1515.test.ts;
// here a one-time recovery code mints the session through the LAN sharing service itself.
// Run with: pnpm exec tsx --test tests/passkey-lan-wiring.row1515.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createOrvletEngineLanSharing,
  type LanSharingMethod,
} from "../packages/desktop/src/main/orvletEngineLanSharing.ts";
import { PasskeySharedAccess } from "../packages/desktop/src/main/passkeySharedAccess.row1515.ts";

const encryption = {
  async encrypt(plaintext: string) {
    return Buffer.from(`sealed:${plaintext}`).toString("base64");
  },
  async decrypt(ciphertext: string) {
    return Buffer.from(ciphertext, "base64")
      .toString("utf8")
      .replace(/^sealed:/u, "");
  },
};

test("LAN sharing start and key reveal require a live passkey session while gating is on, and behave as before while off", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-passkey-lan-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const calls: LanSharingMethod[] = [];
  const sharing = createOrvletEngineLanSharing({
    engine: {
      async lanSharing(method: LanSharingMethod) {
        calls.push(method);
        return {
          enabled: method === "lanSharingStart",
          address: "192.168.1.20",
          port: 47832,
          advertised: [],
          clients: [],
        };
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
    networkInterfaces: () => ({
      en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
    }),
    hostName: () => "test-mac",
    logger: { info: () => {}, warn: () => {} },
  });
  const startRequest = {
    address: "192.168.1.20",
    port: 47832,
    advertise: false,
    advertiseOpenAI: false,
  };

  // Gating off (default): exactly as before, no token needed.
  assert.equal((await sharing.passkeyStatus())?.enabled, false);
  assert.equal((await sharing.start(startRequest)).status.enabled, true);
  assert.match(await sharing.revealKey(), /^orvlet-lan-/u);

  // Turn gating on through the LAN surface; a recovery code mints one session, exactly once.
  const code = await sharing.generatePasskeyRecoveryCode();
  await sharing.setPasskeyEnabled(true);
  await assert.rejects(sharing.start(startRequest), /passkey session is required/iu);
  const { sessionToken, session } = await sharing.redeemPasskeyRecoveryCode(code);
  await assert.rejects(sharing.redeemPasskeyRecoveryCode(code), /already used/iu);

  const view = await sharing.view();
  assert.equal(view.passkey?.enabled, true);
  assert.equal(
    view.passkey?.sessions.find((entry) => entry.id === session.id)?.expiresAt,
    session.expiresAt,
  );
  assert.ok(
    !JSON.stringify(view).includes(sessionToken),
    "the view never carries the session token",
  );

  assert.equal(
    (await sharing.start({ ...startRequest, passkeySessionToken: sessionToken })).status.enabled,
    true,
  );
  assert.match(await sharing.revealKey(sessionToken), /^orvlet-lan-/u);

  // Revoking the session makes the next gated request fail at once.
  await sharing.revokePasskeySession(session.id);
  await assert.rejects(
    sharing.start({ ...startRequest, passkeySessionToken: sessionToken }),
    /not valid/iu,
  );
  await assert.rejects(sharing.revealKey(sessionToken), /not valid/iu);

  const status = await sharing.passkeyStatus();
  assert.ok(
    status?.history.some((entry) => entry.kind === "recovery-code-used"),
    "recovery use is in the visible history",
  );
  assert.ok(calls.includes("lanSharingStart"));
});
