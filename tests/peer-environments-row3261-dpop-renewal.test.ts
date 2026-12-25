// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test tests/peer-environments-row3261-dpop-renewal.test.ts
// Row 3261: two real instances over pinned-certificate https://127.0.0.1, DPoP proof generation,
// clock-skew tolerance, replay refusal, sliding renewal, key rotation and automatic link refresh
// without dropping the active peer session (specs/peer-environments.md).
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RemoteControlState } from "../packages/shared/src/index.ts";
import {
  DPOP_SESSION_MAX_LIFETIME_MS,
  DPOP_SESSION_TTL_MS,
  LINK_LIFETIME_MS,
} from "../packages/shared/src/peer-environments.ts";
import { createRemoteControlCertificate } from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { createDpopProof, SESSION_EXPIRES_HEADER } from "../packages/desktop/src/main/remoteControl/peerSessionRenewal.ts";
import { PeerEnvironmentService } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentService.ts";
import { PeerEnvironmentStore } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentStore.ts";

const fakeEncryption = {
  encrypt: async (plaintext: string) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.slice("sealed:".length), "base64").toString(),
};

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === "object" && address ? address.port : 0;
}

function callHost(options: {
  port: number;
  ca: string;
  method?: string;
  path: string;
  authorization?: string;
  dpop?: string;
  body?: unknown;
}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }>(
    (resolve, reject) => {
      const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
      const request = httpsRequest(
        {
          host: "127.0.0.1",
          port: options.port,
          method: options.method ?? "GET",
          path: options.path,
          ca: options.ca,
          checkServerIdentity: () => undefined,
          headers: {
            host: `127.0.0.1:${options.port}`,
            ...(options.authorization ? { authorization: options.authorization } : {}),
            ...(options.dpop ? { dpop: options.dpop } : {}),
            ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            let body: Record<string, unknown> = {};
            try {
              body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            } catch {
              body = {};
            }
            resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
          });
        },
      );
      request.on("error", reject);
      if (payload) request.write(payload);
      request.end();
    },
  );
}

async function createHostFixture(t: TestContext, clock: { value: number }, name: string) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-r3261-"));
  const port = await freePort();
  const logs: string[] = [];
  const relay = new RemoteControlRelay({
    now: () => clock.value,
    windowOrder: () => [1],
    sendWindowState: () => {},
    sendAction: () => true,
    sendStart: () => true,
    sentMessages: () => [],
  });
  const filePath = join(home, "remote-control.json");
  const controller = new RemoteControlController({
    store: new RemoteControlStore(filePath, fakeEncryption),
    relay,
    listInterfaces: () => [{ kind: "lan", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: (_state: RemoteControlState) => {},
    logger: {
      info: (...args) => logs.push(args.map(String).join(" ")),
      warn: (...args) => logs.push(args.map(String).join(" ")),
    },
    now: () => clock.value,
    hostInfo: () => ({ name, version: "test" }),
    linksEnabled: () => true,
    createCertificate: (addr: string) => createRemoteControlCertificate(addr, new Date(clock.value), ["127.0.0.1", "localhost"]),
  });
  await controller.initialize();
  const started = await controller.configure({ enabled: true, address: "127.0.0.1", port });
  assert.equal(started.running, true);
  const ca = (JSON.parse(await readFile(filePath, "utf8")) as { certificatePem: string }).certificatePem;
  const fingerprint = started.fingerprint!.replace(/:/gu, "").toLowerCase();

  t.after(async () => {
    await controller.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });

  return { home, port, ca, fingerprint, controller, clock, logs };
}

async function pairingCode(host: Awaited<ReturnType<typeof createHostFixture>>) {
  const started = await host.controller.startPairing(["orchestration:read"]);
  return started.pairing!.code;
}

test("Pinned HTTPS peer transport + DPoP: pin mismatch refused, skew ±60 s, replay refused, sliding renewal, key rotation, link refresh keeps the session", async (t) => {
  const clock = { value: Date.now() };
  const host = await createHostFixture(t, clock, "Host Mac");
  const otherHost = await createHostFixture(t, clock, "Other Mac");

  const client = new PeerEnvironmentService({
    store: new PeerEnvironmentStore(join(host.home, "client-peers.json"), fakeEncryption),
    logger: { info: () => {}, warn: () => {} },
    now: () => clock.value,
    machineName: () => "Client Mac",
    interfaces: () => ({}),
    onChanged: () => {},
    probeTimeoutMs: 1500,
  });
  await client.initialize();
  t.after(() => client.stop());
  await client.act({ type: "setLinksEnabled", enabled: true });

  // 1. Certificate pin mismatch is refused before any pairing request reaches the other host.
  const otherCode = await pairingCode(otherHost);
  await assert.rejects(
    client.act({
      type: "add",
      address: `https://127.0.0.1:${otherHost.port}/#fp=${host.fingerprint}`,
      code: otherCode,
      name: "Mismatched Mac",
      linkAccess: "full",
    }),
    /different certificate|pinned/iu,
  );
  assert.equal(client.getState().environments.length, 0);
  assert.equal(otherHost.controller.getState().devices.length, 0, "nothing paired: the code never crossed the unpinned TLS session");

  // 2. Initial handshake over the live pinned listener.
  const started = await host.controller.startPairing([], "full");
  const pairedAt = clock.value;
  await client.act({
    type: "add",
    address: `https://127.0.0.1:${host.port}/#fp=${host.fingerprint}`,
    code: started.pairing!.code,
    name: "Host Mac",
    linkAccess: "full",
  });
  const env = client.getState().environments[0]!;
  assert.equal(env.connected, true);
  assert.equal(env.link?.access, "full");
  assert.equal(env.link?.expiresAt, pairedAt + LINK_LIFETIME_MS);
  const initialRouteId = env.activeRouteId;
  assert.ok(initialRouteId);
  assert.equal((await client.callEnvironment(env.id, { method: "GET", path: "/api/v1/session" })).ok, true);

  // 3. DPoP binding and initial handshake (ES256).
  const dpopBase = clock.value;
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = publicKey.export({ format: "jwk" });
  const pairUrl = `https://127.0.0.1:${host.port}/api/v1/pair`;
  const dpopPairing = await host.controller.startPairing(["orchestration:read"]);
  const pairProof = createDpopProof({
    privateKey,
    publicJwk,
    alg: "ES256",
    method: "POST",
    url: pairUrl,
    jti: "row3261-pair-0001",
    iatSeconds: clock.value / 1000,
  });
  const paired = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/pair",
    dpop: pairProof,
    body: { code: dpopPairing.pairing!.code, deviceName: "DPoP Client" },
  });
  assert.equal(paired.status, 200);
  const token = String(paired.body.token);
  const deviceId = (paired.body.device as { id: string }).id;
  assert.equal((paired.body.session as { expiresAt: number }).expiresAt, dpopBase + DPOP_SESSION_TTL_MS);

  const sessionUrl = `https://127.0.0.1:${host.port}/api/v1/session`;
  const dpopCall = (options: { method?: "GET" | "POST"; path?: string; proof: string; body?: unknown }) =>
    callHost({
      port: host.port,
      ca: host.ca,
      method: options.method ?? "GET",
      path: options.path ?? "/api/v1/session",
      authorization: `DPoP ${token}`,
      dpop: options.proof,
      ...(options.body !== undefined ? { body: options.body } : {}),
    });
  const proofAt = (secondsOffset: number, jti: string, url = sessionUrl, method = "GET", key = { privateKey, publicJwk }) =>
    createDpopProof({
      privateKey: key.privateKey,
      publicJwk: key.publicJwk,
      alg: "ES256",
      method,
      url,
      jti,
      iatSeconds: clock.value / 1000 + secondsOffset,
      accessToken: token,
    });

  // Plain Bearer on a DPoP-bound token is refused.
  assert.equal((await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", authorization: `Bearer ${token}` })).status, 401);

  // 4. Clock skew: ±30 s accepted, ±90 s refused, in both directions.
  assert.equal((await dpopCall({ proof: proofAt(30, "row3261-skew-plus-30") })).status, 200);
  assert.equal((await dpopCall({ proof: proofAt(-30, "row3261-skew-minus-30") })).status, 200);
  assert.equal((await dpopCall({ proof: proofAt(90, "row3261-skew-plus-90") })).status, 401);
  assert.equal((await dpopCall({ proof: proofAt(-90, "row3261-skew-minus-90") })).status, 401);

  // 5. Replay of an already accepted (jkt, jti) is refused.
  const replayProof = proofAt(0, "row3261-replay-0001");
  assert.equal((await dpopCall({ proof: replayProof })).status, 200);
  assert.equal((await dpopCall({ proof: replayProof })).status, 401);

  // 6. Sliding renewal inside the <50% window extends only forwards, bounded by the absolute ceiling.
  clock.value = dpopBase + 40 * 60_000;
  const slide = await dpopCall({ proof: proofAt(0, "row3261-slide-0001") });
  assert.equal(slide.status, 200);
  const slidExpiry = Number(slide.headers[SESSION_EXPIRES_HEADER.toLowerCase()]);
  assert.equal(slidExpiry, clock.value + DPOP_SESSION_TTL_MS);
  assert.ok(slidExpiry <= dpopBase + DPOP_SESSION_MAX_LIFETIME_MS);

  // 7. DPoP key rotation: new proof key in the body, authenticated by the old key, no expiry change.
  clock.value = dpopBase + 45 * 60_000;
  const rotatedKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const rotatedJwk = rotatedKeys.publicKey.export({ format: "jwk" });
  const rotateUrl = `https://127.0.0.1:${host.port}/api/v1/session/dpop/rotate`;
  const rotateAuthProof = proofAt(0, "row3261-rotate-auth-1", rotateUrl, "POST");
  const rotateNewProof = createDpopProof({
    privateKey: rotatedKeys.privateKey,
    publicJwk: rotatedJwk,
    alg: "ES256",
    method: "POST",
    url: rotateUrl,
    jti: "row3261-rotate-new-1",
    iatSeconds: clock.value / 1000,
    accessToken: token,
  });
  const rotate = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/session/dpop/rotate",
    authorization: `DPoP ${token}`,
    dpop: rotateAuthProof,
    body: { jwk: rotatedJwk, proof: rotateNewProof },
  });
  assert.equal(rotate.status, 200, JSON.stringify(rotate.body));
  assert.equal((rotate.body as { expiresAt: number }).expiresAt, slidExpiry, "rotation never extends the session");

  // The old key no longer authenticates; the new key does.
  assert.equal((await dpopCall({ proof: proofAt(0, "row3261-old-key-after") })).status, 401);
  const newKeyProof = (jti: string) =>
    createDpopProof({
      privateKey: rotatedKeys.privateKey,
      publicJwk: rotatedJwk,
      alg: "ES256",
      method: "GET",
      url: sessionUrl,
      jti,
      iatSeconds: clock.value / 1000,
      accessToken: token,
    });
  assert.equal((await dpopCall({ proof: newKeyProof("row3261-new-key-ok") })).status, 200);

  // Replaying the rotation proof is refused even though the new key authenticates the request.
  const rotateAuthProof2 = createDpopProof({
    privateKey: rotatedKeys.privateKey,
    publicJwk: rotatedJwk,
    alg: "ES256",
    method: "POST",
    url: rotateUrl,
    jti: "row3261-rotate-auth-2",
    iatSeconds: clock.value / 1000,
    accessToken: token,
  });
  const replayedRotation = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/session/dpop/rotate",
    authorization: `DPoP ${token}`,
    dpop: rotateAuthProof2,
    body: { jwk: rotatedJwk, proof: rotateNewProof },
  });
  assert.equal(replayedRotation.status, 401, "a replayed rotation proof is refused");

  // Rotating to the key already bound is refused with a fresh proof.
  const rotateAuthProof3 = createDpopProof({
    privateKey: rotatedKeys.privateKey,
    publicJwk: rotatedJwk,
    alg: "ES256",
    method: "POST",
    url: rotateUrl,
    jti: "row3261-rotate-auth-3",
    iatSeconds: clock.value / 1000,
    accessToken: token,
  });
  const sameKeyProof = createDpopProof({
    privateKey: rotatedKeys.privateKey,
    publicJwk: rotatedJwk,
    alg: "ES256",
    method: "POST",
    url: rotateUrl,
    jti: "row3261-rotate-same-1",
    iatSeconds: clock.value / 1000,
    accessToken: token,
  });
  const sameRotation = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/session/dpop/rotate",
    authorization: `DPoP ${token}`,
    dpop: rotateAuthProof3,
    body: { jwk: rotatedJwk, proof: sameKeyProof },
  });
  assert.equal(sameRotation.status, 400);

  // An expired DPoP session is refused and never renewed.
  clock.value = slidExpiry + 1;
  assert.equal((await dpopCall({ proof: newKeyProof("row3261-expired-1") })).status, 401);
  const expiredRenew = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/session/renew",
    authorization: `DPoP ${token}`,
    dpop: createDpopProof({
      privateKey: rotatedKeys.privateKey,
      publicJwk: rotatedJwk,
      alg: "ES256",
      method: "POST",
      url: `https://127.0.0.1:${host.port}/api/v1/session/renew`,
      jti: "row3261-expired-renew-1",
      iatSeconds: clock.value / 1000,
      accessToken: token,
    }),
    body: {},
  });
  assert.equal(expiredRenew.status, 401);

  // 8. Automatic peer-link renewal adopts the newer expiry in place without dropping the session.
  const linkEnv = client.getState().environments[0]!;
  const beforeRouteId = linkEnv.activeRouteId;
  const beforeRoutes = linkEnv.routes.length;
  clock.value = pairedAt + Math.floor(LINK_LIFETIME_MS * 0.6);
  const renewedCall = await client.callEnvironment(linkEnv.id, { method: "GET", path: "/api/v1/session" });
  assert.equal(renewedCall.ok, true);
  assert.equal(renewedCall.sessionExpiresAt, clock.value + LINK_LIFETIME_MS);
  const after = client.getState().environments[0]!;
  assert.equal(after.link?.expiresAt, clock.value + LINK_LIFETIME_MS);
  assert.equal(after.connected, true, "renewal keeps the environment connected");
  assert.equal(after.activeRouteId, beforeRouteId, "renewal does not re-probe or move the active route");
  assert.equal(after.routes.length, beforeRoutes);

  // Neither token nor key material appears in the host event log.
  const audit = `${host.logs.join("\n")}\n${JSON.stringify(host.controller.getState().activity)}`;
  assert.equal(audit.includes(token), false);
  assert.equal(audit.includes(String(rotatedJwk.x)), false);
  assert.ok(host.controller.getState().activity.some((entry) => entry.action === "rotate"));

  // The other instance was never touched and holds no paired device.
  assert.equal(otherHost.controller.getState().devices.length, 0);
  assert.equal(client.getState().environments.length, 1);
  assert.equal(deviceId.length > 0, true);
});

test("Concurrent DPoP key rotations enforce CAS inside serialize(), non-DPoP returns 400 before proof checks, and signed-out returns 401", async (t) => {
  const clock = { value: Date.now() };
  const host = await createHostFixture(t, clock, "CAS Host Mac");
  const pairUrl = `https://127.0.0.1:${host.port}/api/v1/pair`;
  const rotateUrl = `https://127.0.0.1:${host.port}/api/v1/session/dpop/rotate`;
  const sessionUrl = `https://127.0.0.1:${host.port}/api/v1/session`;

  // 1. Pair a plain Bearer device and verify /session/dpop/rotate returns 400 BEFORE verifying body proof
  //    or recording auth failures / replay entries.
  const bearerPair = await host.controller.startPairing(["orchestration:read"]);
  const bearerPaired = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/pair",
    body: { code: bearerPair.pairing!.code, deviceName: "Plain Bearer Device" },
  });
  assert.equal(bearerPaired.status, 200);
  const bearerToken = String(bearerPaired.body.token);

  for (let i = 0; i < 8; i += 1) {
    const res = await callHost({
      port: host.port,
      ca: host.ca,
      method: "POST",
      path: "/api/v1/session/dpop/rotate",
      authorization: `Bearer ${bearerToken}`,
      body: { jwk: { kty: "EC", crv: "P-256", x: "invalid", y: "invalid" }, proof: "bad.proof.jwt" },
    });
    assert.equal(res.status, 400, "non-DPoP session must fail immediately with 400 without auth failure lockout");
  }
  // If auth failures had been recorded for those 8 bad proofs, the IP would now be 429-locked.
  assert.equal(
    (await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", authorization: `Bearer ${bearerToken}` })).status,
    200,
    "non-DPoP rotation 400 must not record auth failures or trigger rate-limit lockout",
  );

  // 2. Pair a DPoP device with K1 and race two concurrent rotations: K1 -> K2 and K1 -> K3.
  const k1 = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const k2 = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const k3 = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk1 = k1.publicKey.export({ format: "jwk" });
  const jwk2 = k2.publicKey.export({ format: "jwk" });
  const jwk3 = k3.publicKey.export({ format: "jwk" });

  const dpopPairing = await host.controller.startPairing(["orchestration:read"]);
  const paired = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/pair",
    dpop: createDpopProof({
      privateKey: k1.privateKey,
      publicJwk: jwk1,
      alg: "ES256",
      method: "POST",
      url: pairUrl,
      jti: "cas-pair-1",
      iatSeconds: clock.value / 1000,
    }),
    body: { code: dpopPairing.pairing!.code, deviceName: "CAS DPoP Client" },
  });
  assert.equal(paired.status, 200);
  const token = String(paired.body.token);

  const [res2, res3] = await Promise.all([
    callHost({
      port: host.port,
      ca: host.ca,
      method: "POST",
      path: "/api/v1/session/dpop/rotate",
      authorization: `DPoP ${token}`,
      dpop: createDpopProof({
        privateKey: k1.privateKey,
        publicJwk: jwk1,
        alg: "ES256",
        method: "POST",
        url: rotateUrl,
        jti: "cas-race-auth-2",
        iatSeconds: clock.value / 1000,
        accessToken: token,
      }),
      body: {
        jwk: jwk2,
        proof: createDpopProof({
          privateKey: k2.privateKey,
          publicJwk: jwk2,
          alg: "ES256",
          method: "POST",
          url: rotateUrl,
          jti: "cas-race-new-2",
          iatSeconds: clock.value / 1000,
          accessToken: token,
        }),
      },
    }),
    callHost({
      port: host.port,
      ca: host.ca,
      method: "POST",
      path: "/api/v1/session/dpop/rotate",
      authorization: `DPoP ${token}`,
      dpop: createDpopProof({
        privateKey: k1.privateKey,
        publicJwk: jwk1,
        alg: "ES256",
        method: "POST",
        url: rotateUrl,
        jti: "cas-race-auth-3",
        iatSeconds: clock.value / 1000,
        accessToken: token,
      }),
      body: {
        jwk: jwk3,
        proof: createDpopProof({
          privateKey: k3.privateKey,
          publicJwk: jwk3,
          alg: "ES256",
          method: "POST",
          url: rotateUrl,
          jti: "cas-race-new-3",
          iatSeconds: clock.value / 1000,
          accessToken: token,
        }),
      },
    }),
  ]);

  const statuses = [res2.status, res3.status].sort((a, b) => a - b);
  assert.equal(statuses[0], 200, `expected exactly one concurrent rotation to succeed: ${JSON.stringify([res2, res3])}`);
  assert.ok(
    statuses[1] === 409 || statuses[1] === 401,
    `expected stale second concurrent rotation to fail with 409/401, got ${statuses[1]}`,
  );

  const winner = res2.status === 200 ? { key: k2, jwk: jwk2 } : { key: k3, jwk: jwk3 };
  const loser = res2.status === 200 ? { key: k3, jwk: jwk3 } : { key: k2, jwk: jwk2 };

  const sessionCheck = (pair: { key: typeof k1; jwk: typeof jwk1 }, jti: string) =>
    callHost({
      port: host.port,
      ca: host.ca,
      path: "/api/v1/session",
      authorization: `DPoP ${token}`,
      dpop: createDpopProof({
        privateKey: pair.key.privateKey,
        publicJwk: pair.jwk,
        alg: "ES256",
        method: "GET",
        url: sessionUrl,
        jti,
        iatSeconds: clock.value / 1000,
        accessToken: token,
      }),
    });

  assert.equal((await sessionCheck(winner, "cas-verify-winner")).status, 200, "winning key must stay bound");
  assert.equal((await sessionCheck(loser, "cas-verify-loser")).status, 401, "losing key must not overwrite winner");
  assert.equal((await sessionCheck({ key: k1, jwk: jwk1 }, "cas-verify-old")).status, 401, "old key K1 must not work");

  // 3. Signed-out/missing device returns 401 (not 400) from controller.rotateDpopKey.
  const deviceRecord = host.controller.devices().find((entry) => entry.name === "CAS DPoP Client");
  assert.ok(deviceRecord);
  await host.controller.signOut(deviceRecord);
  const afterSignOut = await host.controller.rotateDpopKey(deviceRecord, "aaaaaaaaaaaaaaaaaaaa", deviceRecord.dpop?.jkt);
  assert.equal(afterSignOut.ok, false);
  if (!afterSignOut.ok) {
    assert.equal(afterSignOut.status, 401);
  }
});
