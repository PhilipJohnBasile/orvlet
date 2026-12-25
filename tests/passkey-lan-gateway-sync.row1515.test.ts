// Row 1515 gateway sync (specs/wave5-services-rows1515-1480-1526.md): Main keeps the Swift
// LAN gateway's enforced passkey session set in step with the sealed store — the start
// payload, a push on every mint/revoke/gating change, hashes only (never raw tokens), and
// view() re-pushes after a failed push so the gateway converges.
// Run with: pnpm exec tsx --test tests/passkey-lan-gateway-sync.row1515.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
    return Buffer.from(ciphertext, "base64").toString("utf8").replace(/^sealed:/u, "");
  },
};

interface GatewayPayload {
  required: boolean;
  sessions: Array<{ tokenHash: string; expiresAt: number }>;
}
const hashOf = (token: string) => createHash("sha256").update(token).digest("base64url");

test("passkey session hashes sync into the engine gateway on start, mint and revoke", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-passkey-sync-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const calls: Array<{ method: LanSharingMethod; params?: Record<string, unknown> }> = [];
  const warnings: string[] = [];
  let running = false;
  let failNextSync = false;
  const sharing = createOrvletEngineLanSharing({
    engine: {
      async lanSharing(method: LanSharingMethod, params?: Record<string, unknown>) {
        calls.push({ method, params });
        if (method === "lanSharingPasskeySessions" && failNextSync) {
          failNextSync = false;
          throw new Error("engine busy");
        }
        if (method === "lanSharingStart") running = true;
        if (method === "lanSharingStop") running = false;
        return { enabled: running, address: "192.168.1.20", port: 47832, advertised: [], clients: [] };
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
    logger: { info: () => {}, warn: (message) => warnings.push(message) },
  });
  const startRequest = { address: "192.168.1.20", port: 47832, advertise: false, advertiseOpenAI: false };
  const syncPayloads = (): GatewayPayload[] =>
    calls.filter((c) => c.method === "lanSharingPasskeySessions").map((c) => c.params?.lanPasskey as GatewayPayload);
  const startPayload = (): GatewayPayload => {
    const lan = calls.filter((c) => c.method === "lanSharingStart").at(-1)?.params?.lan as { passkey: GatewayPayload } | undefined;
    assert.ok(lan, "a lanSharingStart call was recorded");
    return lan.passkey;
  };

  // Gating off: the start payload says so, with no sessions.
  await sharing.start(startRequest);
  assert.deepEqual(startPayload(), { required: false, sessions: [] });

  // Gating on pushes at once; redeeming a recovery code pushes the minted session's hash.
  const code = await sharing.generatePasskeyRecoveryCode();
  await sharing.setPasskeyEnabled(true);
  assert.deepEqual(syncPayloads().at(-1), { required: true, sessions: [] });
  const first = await sharing.redeemPasskeyRecoveryCode(code);
  assert.deepEqual(syncPayloads().at(-1), {
    required: true,
    sessions: [{ tokenHash: hashOf(first.sessionToken), expiresAt: first.session.expiresAt }],
  });

  // A (re)start carries the same set; raw tokens never reach the engine.
  await sharing.start({ ...startRequest, passkeySessionToken: first.sessionToken });
  assert.deepEqual(startPayload().sessions, [{ tokenHash: hashOf(first.sessionToken), expiresAt: first.session.expiresAt }]);
  assert.ok(!JSON.stringify(calls).includes(first.sessionToken), "no raw session token in any engine call");

  // A second session joins the set; revoking the first removes only it.
  const second = await sharing.redeemPasskeyRecoveryCode(await sharing.generatePasskeyRecoveryCode());
  assert.equal(syncPayloads().at(-1)?.sessions.length, 2);
  await sharing.revokePasskeySession(first.session.id);
  assert.deepEqual(syncPayloads().at(-1)?.sessions, [{ tokenHash: hashOf(second.sessionToken), expiresAt: second.session.expiresAt }]);

  // A failed push is logged, and view() re-pushes the changed set so the gateway converges.
  const before = syncPayloads().length;
  failNextSync = true;
  await sharing.revokePasskeySession(second.session.id);
  assert.ok(warnings.some((w) => /passkey session sync/iu.test(w)), warnings.join("\n"));
  await sharing.view();
  assert.ok(syncPayloads().length > before + 1, "view() pushed again after the failure");
  assert.deepEqual(syncPayloads().at(-1), { required: true, sessions: [] });
});
