// Run with: pnpm exec tsx --test tests/peer-environments-wave2c.test.ts
// Wave 2C (specs/peer-environments.md): Host-header multi-name resolution, transitive pairing
// brokering, sliding auto-renewal for peer links & RFC 9449 DPoP sessions, and read-only remote
// thread projection preserving workspaceIdentity separation.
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
  PEER_LINK_MAX_LIFETIME_MS,
  TRANSITIVE_PAIRING_TTL_MS,
  type EnvironmentScope,
  type LinkAccessMode,
} from "../packages/shared/src/peer-environments.ts";
import { createRemoteControlCertificate } from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { extractCertificateSanHosts, resolveAllowedHostsForListener } from "../packages/desktop/src/main/remoteControl/peerHostResolution.ts";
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
  hostHeader?: string;
  origin?: string;
  authorization?: string;
  dpop?: string;
  body?: unknown;
}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }>((resolve, reject) => {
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
          host: options.hostHeader ?? `127.0.0.1:${options.port}`,
          ...(options.origin ? { origin: options.origin } : {}),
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
          } catch {}
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
        });
      },
    );
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

async function createHostFixture(
  t: TestContext,
  options: {
    name?: string;
    extraSans?: string[];
    allowedHosts?: string[];
    transitivePolicy?: () => Promise<{ allowed: boolean; scopeCeiling?: readonly EnvironmentScope[] }>;
    clock?: { value: number };
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-w2c-"));
  const port = await freePort();
  const clock = options.clock ?? { value: Date.now() };
  const hostLabs = { on: true };
  const logs: string[] = [];
  const watchedSnapshots: string[][] = [];
  const relay = new RemoteControlRelay({
    now: () => clock.value,
    windowOrder: () => [1],
    sendWindowState: (_windowId, state) => {
      watchedSnapshots.push(state.watchedTaskIds);
    },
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
    hostInfo: () => ({ name: options.name ?? "Host Mac", version: "test" }),
    linksEnabled: () => hostLabs.on,
    ...(options.extraSans
      ? { createCertificate: (addr: string) => createRemoteControlCertificate(addr, new Date(clock.value), options.extraSans) }
      : {}),
    ...(options.transitivePolicy ? { transitivePairingPolicy: options.transitivePolicy } : {}),
  });
  await controller.initialize();
  const started = await controller.configure({
    enabled: true,
    address: "127.0.0.1",
    port,
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  });
  assert.equal(started.running, true);
  const ca = (JSON.parse(await readFile(filePath, "utf8")) as { certificatePem: string }).certificatePem;
  const fingerprint = started.fingerprint!.replace(/:/gu, "").toLowerCase();

  t.after(async () => {
    await controller.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });

  const pairLink = async (ceiling: LinkAccessMode, machine = "Peer A") => {
    const pairing = await controller.startPairing([], ceiling);
    const res = await callHost({
      port,
      ca,
      method: "POST",
      path: "/api/v1/pair",
      body: { code: pairing.pairing!.code, deviceName: machine, link: { access: ceiling, machine } },
    });
    assert.equal(res.status, 200);
    return { token: String(res.body.token), id: (res.body.device as { id: string }).id };
  };

  return { home, port, ca, fingerprint, controller, relay, clock, hostLabs, logs, watchedSnapshots, pairLink };
}

test("Host-header multi-name resolution: accepts SAN-verified & configured hosts, refuses unknown hosts (421) and cross-host Origin (403)", async (t) => {
  const host = await createHostFixture(t, {
    extraSans: ["studio.local", "100.64.0.9", "*.wildcard.invalid"],
    allowedHosts: ["127.0.0.1:9443", "relay.example.test"],
  });

  const sans = extractCertificateSanHosts(host.ca);
  assert.ok(sans.includes("localhost"));
  assert.ok(sans.includes("127.0.0.1"));
  assert.ok(sans.includes("studio.local"));
  assert.ok(sans.includes("100.64.0.9"));
  assert.equal(sans.some((entry) => entry.includes("*")), false, "wildcard SANs are never accepted");

  const resolved = resolveAllowedHostsForListener({
    expectedHost: `127.0.0.1:${host.port}`,
    boundPort: host.port,
    certificatePem: host.ca,
    allowedHosts: ["127.0.0.1:9443", "relay.example.test"],
  });
  assert.ok(resolved.includes(`studio.local:${host.port}`));
  assert.ok(resolved.includes("127.0.0.1:9443"));
  assert.ok(resolved.includes("relay.example.test"));

  const peer = await host.pairLink("full");
  const auth = `Bearer ${peer.token}`;

  // SAN-verified alternate DNS & IP at bound port succeed (including trailing dot & uppercase).
  assert.equal((await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: `studio.local:${host.port}`, authorization: auth })).status, 200);
  assert.equal((await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: `STUDIO.LOCAL.:${host.port}`, authorization: auth })).status, 200);
  assert.equal((await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: `100.64.0.9:${host.port}`, authorization: auth })).status, 200);
  assert.equal((await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: `localhost:${host.port}`, authorization: auth })).status, 200);

  // Configured SSH forward & bare relay hostname succeed.
  assert.equal((await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: "127.0.0.1:9443", authorization: auth })).status, 200);
  assert.equal((await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: "relay.example.test", authorization: auth })).status, 200);
  assert.equal((await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: "relay.example.test:443", authorization: auth })).status, 200);

  // Anti-DNS-rebinding: unknown host or SAN on wrong port is refused with 421.
  assert.equal((await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: `evil.attacker.test:${host.port}`, authorization: auth })).status, 421);
  assert.equal((await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: "studio.local:9999", authorization: auth })).status, 421);

  // Same-host Origin succeeds; cross-host Origin (even to another allowed host on the same listener) is 403.
  assert.equal(
    (await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: `studio.local:${host.port}`, origin: `https://studio.local:${host.port}`, authorization: auth })).status,
    200,
  );
  assert.equal(
    (await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", hostHeader: `studio.local:${host.port}`, origin: `https://127.0.0.1:${host.port}`, authorization: auth })).status,
    403,
  );
});

test("Transitive pairing broker: 3-min TTL, single-use, strict scope attenuation, non-full/policy refusal, zero code leakage", async (t) => {
  const policyState: { allowed: boolean; scopeCeiling?: readonly EnvironmentScope[] } = {
    allowed: true,
    scopeCeiling: ["orchestration:read", "orchestration:operate", "diagnostics:read"],
  };
  const host = await createHostFixture(t, { transitivePolicy: async () => policyState });

  const fullPeer = await host.pairLink("full", "Machine A");
  const limitedPeer = await host.pairLink("limited", "Limited Peer");
  const readPeer = await host.pairLink("read", "Read Peer");
  const pairingPhone = await host.controller.startPairing();
  const phoneRes = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/pair",
    body: { code: pairingPhone.pairing!.code, deviceName: "Direct Phone" },
  });
  const phoneToken = String(phoneRes.body.token);

  // Non-full links and direct devices are strictly refused (403).
  const limitedAttempt = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/peer/pairing-broker",
    authorization: `Bearer ${limitedPeer.token}`,
    body: { purpose: "peer-link", linkAccess: "read" },
  });
  assert.equal(limitedAttempt.status, 403);
  assert.equal(limitedAttempt.body.deniedCode, "not-a-full-access-link");

  const readAttempt = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/peer/pairing-broker",
    authorization: `Bearer ${readPeer.token}`,
    body: { purpose: "peer-link", linkAccess: "read" },
  });
  assert.equal(readAttempt.status, 403);

  const phoneAttempt = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/peer/pairing-broker",
    authorization: `Bearer ${phoneToken}`,
    body: { purpose: "client", requestedScopes: ["orchestration:read"] },
  });
  assert.equal(phoneAttempt.status, 403);
  assert.equal(phoneAttempt.body.deniedCode, "not-a-full-access-link");

  // Managed policy refusal fails closed.
  policyState.allowed = false;
  const policyDenied = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/peer/pairing-broker",
    authorization: `Bearer ${fullPeer.token}`,
    body: { purpose: "peer-link", linkAccess: "read" },
  });
  assert.equal(policyDenied.status, 403);
  assert.equal(policyDenied.body.deniedCode, "policy-forbidden");
  policyState.allowed = true;

  // Scope attenuation: requested ∩ caller ∩ policyCeiling (drops terminal:operate AND source-control:write excluded by policyCeiling).
  const brokered = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/peer/pairing-broker",
    authorization: `Bearer ${fullPeer.token}`,
    body: {
      purpose: "client",
      requestedScopes: ["orchestration:read", "source-control:write", "terminal:operate"],
      targetLabel: "Machine C",
    },
  });
  assert.equal(brokered.status, 200);
  const code = String(brokered.body.code);
  assert.equal(brokered.body.expiresAt, host.clock.value + TRANSITIVE_PAIRING_TTL_MS);
  assert.deepEqual(brokered.body.scopes, ["orchestration:read"]);

  // Empty scope intersection is refused.
  const emptyScopes = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/peer/pairing-broker",
    authorization: `Bearer ${fullPeer.token}`,
    body: { purpose: "client", requestedScopes: ["terminal:operate"] },
  });
  assert.equal(emptyScopes.status, 403);
  assert.equal(emptyScopes.body.deniedCode, "no-scopes");

  // Single-use redemption: first succeeds with attenuated scopes & "(via Machine A)" attribution; second fails.
  const firstRedeem = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/pair",
    body: { code, deviceName: "Machine C" },
  });
  assert.equal(firstRedeem.status, 200);
  assert.match(String((firstRedeem.body.device as { name: string }).name), /\(via Machine A\)/u);
  const redeemedToken = String(firstRedeem.body.token);
  const redeemedSession = await callHost({
    port: host.port,
    ca: host.ca,
    path: "/api/v1/session",
    authorization: `Bearer ${redeemedToken}`,
  });
  assert.deepEqual((redeemedSession.body.grant as { scopes: string[] }).scopes, ["orchestration:read"]);

  const replayRedeem = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/pair",
    body: { code, deviceName: "Replay Client" },
  });
  assert.notEqual(replayRedeem.status, 200, "brokered code is strictly single-use");

  // 3-minute TTL expiration: a second brokered code expires past 180s.
  const expiringBroker = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/peer/pairing-broker",
    authorization: `Bearer ${fullPeer.token}`,
    body: { purpose: "peer-link", linkAccess: "limited" },
  });
  assert.equal(expiringBroker.status, 200);
  const expiringCode = String(expiringBroker.body.code);
  host.clock.value += TRANSITIVE_PAIRING_TTL_MS + 1;
  const expiredRedeem = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/pair",
    body: { code: expiringCode, deviceName: "Late Peer", link: { access: "limited", machine: "Late Peer" } },
  });
  assert.equal(expiredRedeem.status, 410);

  // Zero leakage of codes or tokens in logs and activity entries.
  const allAuditText = `${host.logs.join("\n")}\n${JSON.stringify(host.controller.getState().activity)}`;
  assert.equal(allAuditText.includes(code), false, "brokered code must never appear in logs or activity");
  assert.equal(allAuditText.includes(expiringCode), false);
  assert.equal(allAuditText.includes(redeemedToken), false, "device token must never appear in logs or activity");
  assert.ok(host.controller.getState().activity.some((entry) => entry.action === "broker-pair"));
});

test("Sliding auto-renewal: active peer link & RFC 9449 DPoP session renew within <50% window, cap at max lifetime, refuse revoked/expired", async (t) => {
  const baseNow = Date.now();
  const clock = { value: baseNow };
  const host = await createHostFixture(t, { clock });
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

  // 1. Peer link sliding renewal via real pinned HTTPS traffic.
  const started = await host.controller.startPairing([], "full");
  const initialPairedAt = clock.value;
  await client.act({
    type: "add",
    address: `https://127.0.0.1:${host.port}/#fp=${host.fingerprint}`,
    code: started.pairing!.code,
    name: "Host Mac",
    linkAccess: "full",
  });
  const envId = client.getState().environments[0]!.id;
  const initialExpiry = client.getState().environments[0]!.link!.expiresAt;
  assert.equal(initialExpiry, initialPairedAt + LINK_LIFETIME_MS);

  // At 20% elapsed (80% remaining): no sliding renewal yet.
  clock.value += Math.floor(LINK_LIFETIME_MS * 0.2);
  const earlyRes = await client.callEnvironment(envId, { method: "GET", path: "/api/v1/session" });
  assert.equal(earlyRes.ok, true);
  assert.equal(client.getState().environments[0]!.link!.expiresAt, initialExpiry);

  // At 60% elapsed (40% remaining, inside <50% renewal window): slides forward to now + 30d!
  clock.value = initialPairedAt + Math.floor(LINK_LIFETIME_MS * 0.6);
  const renewedRes = await client.callEnvironment(envId, { method: "GET", path: "/api/v1/session" });
  assert.equal(renewedRes.ok, true);
  const expectedSlid = clock.value + LINK_LIFETIME_MS;
  assert.equal(renewedRes.sessionExpiresAt, expectedSlid);
  assert.equal(client.getState().environments[0]!.link!.expiresAt, expectedSlid);

  // Hard max lifetime cap (180 days from pairedAt): advance in 20-day hops until max cap is reached.
  for (let hop = 0; hop < 10; hop += 1) {
    clock.value += 20 * 24 * 60 * 60_000;
    const res = await client.callEnvironment(envId, { method: "GET", path: "/api/v1/session" });
    if (!res.ok) break;
  }
  assert.ok(client.getState().environments[0]!.link!.expiresAt <= initialPairedAt + PEER_LINK_MAX_LIFETIME_MS);

  // 2. DPoP-bound direct client session (ES256 keypair), advancing clock monotonically.
  clock.value += 120_000;
  const dpopBase = clock.value;
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = publicKey.export({ format: "jwk" });
  const otherKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const otherJwk = otherKeys.publicKey.export({ format: "jwk" });

  const dpopPairStart = await host.controller.startPairing(["orchestration:read"]);
  const pairUrl = `https://127.0.0.1:${host.port}/api/v1/pair`;
  const pairProof = createDpopProof({
    privateKey,
    publicJwk,
    alg: "ES256",
    method: "POST",
    url: pairUrl,
    jti: "jti-pair-0001",
    iatSeconds: clock.value / 1000,
  });
  const dpopPaired = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/pair",
    dpop: pairProof,
    body: { code: dpopPairStart.pairing!.code, deviceName: "DPoP Client" },
  });
  assert.equal(dpopPaired.status, 200);
  const dpopToken = String(dpopPaired.body.token);
  const dpopDeviceId = (dpopPaired.body.device as { id: string }).id;
  const dpopInitialExpiry = (dpopPaired.body.session as { expiresAt: number }).expiresAt;
  assert.equal(dpopInitialExpiry, dpopBase + DPOP_SESSION_TTL_MS);

  // Plain Bearer on a DPoP-bound token is refused (401).
  assert.equal(
    (await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", authorization: `Bearer ${dpopToken}` })).status,
    401,
  );

  // Wrong DPoP keypair is refused (401).
  const sessionUrl = `https://127.0.0.1:${host.port}/api/v1/session`;
  const wrongKeyProof = createDpopProof({
    privateKey: otherKeys.privateKey,
    publicJwk: otherJwk,
    alg: "ES256",
    method: "GET",
    url: sessionUrl,
    jti: "jti-wrong-key-1",
    iatSeconds: clock.value / 1000,
    accessToken: dpopToken,
  });
  assert.equal(
    (await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", authorization: `DPoP ${dpopToken}`, dpop: wrongKeyProof })).status,
    401,
  );

  // Valid DPoP proof succeeds; replaying same jti is refused (401).
  const okProof = createDpopProof({
    privateKey,
    publicJwk,
    alg: "ES256",
    method: "GET",
    url: sessionUrl,
    jti: "jti-session-001",
    iatSeconds: clock.value / 1000,
    accessToken: dpopToken,
  });
  const okRes = await callHost({
    port: host.port,
    ca: host.ca,
    path: "/api/v1/session",
    authorization: `DPoP ${dpopToken}`,
    dpop: okProof,
  });
  assert.equal(okRes.status, 200);
  assert.equal(
    (await callHost({ port: host.port, ca: host.ca, path: "/api/v1/session", authorization: `DPoP ${dpopToken}`, dpop: okProof })).status,
    401,
    "DPoP proof jti replay must be refused",
  );

  // Advance 40 minutes into 60-minute DPoP window (<50% remaining): sliding auto-renewal extends expiresAt!
  clock.value += 40 * 60_000;
  const slideProof = createDpopProof({
    privateKey,
    publicJwk,
    alg: "ES256",
    method: "GET",
    url: sessionUrl,
    jti: "jti-session-002",
    iatSeconds: clock.value / 1000,
    accessToken: dpopToken,
  });
  const slideRes = await callHost({
    port: host.port,
    ca: host.ca,
    path: "/api/v1/session",
    authorization: `DPoP ${dpopToken}`,
    dpop: slideProof,
  });
  assert.equal(slideRes.status, 200);
  const slidDpopExpiry = Number(slideRes.headers[SESSION_EXPIRES_HEADER.toLowerCase()]);
  assert.equal(slidDpopExpiry, clock.value + DPOP_SESSION_TTL_MS);
  assert.ok(slidDpopExpiry <= dpopBase + DPOP_SESSION_MAX_LIFETIME_MS);

  // Revoke DPoP device: explicit renew AND normal request are refused (401) and never extend!
  await host.controller.revokeDevice(dpopDeviceId);
  const renewUrl = `https://127.0.0.1:${host.port}/api/v1/session/renew`;
  const revokedRenewProof = createDpopProof({
    privateKey,
    publicJwk,
    alg: "ES256",
    method: "POST",
    url: renewUrl,
    jti: "jti-revoked-renew-1",
    iatSeconds: clock.value / 1000,
    accessToken: dpopToken,
  });
  const revokedRenewRes = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/session/renew",
    authorization: `DPoP ${dpopToken}`,
    dpop: revokedRenewProof,
    body: {},
  });
  assert.equal(revokedRenewRes.status, 401);

  // Expired DPoP session is also strictly refused (401) and never extended.
  const expPairStart = await host.controller.startPairing(["orchestration:read"]);
  const expPairProof = createDpopProof({
    privateKey: otherKeys.privateKey,
    publicJwk: otherJwk,
    alg: "ES256",
    method: "POST",
    url: pairUrl,
    jti: "jti-exp-pair-1",
    iatSeconds: clock.value / 1000,
  });
  const expPaired = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/pair",
    dpop: expPairProof,
    body: { code: expPairStart.pairing!.code, deviceName: "Expiring DPoP Client" },
  });
  assert.equal(expPaired.status, 200);
  const expToken = String(expPaired.body.token);
  clock.value += DPOP_SESSION_TTL_MS + 60_000;
  const expiredRenewProof = createDpopProof({
    privateKey: otherKeys.privateKey,
    publicJwk: otherJwk,
    alg: "ES256",
    method: "POST",
    url: renewUrl,
    jti: "jti-expired-renew-1",
    iatSeconds: clock.value / 1000,
    accessToken: expToken,
  });
  const expiredRenewRes = await callHost({
    port: host.port,
    ca: host.ca,
    method: "POST",
    path: "/api/v1/session/renew",
    authorization: `DPoP ${expToken}`,
    dpop: expiredRenewProof,
    body: {},
  });
  assert.equal(expiredRenewRes.status, 401);
});

test("Read-only remote thread projection: preserves workspaceIdentity separation across same-path workspaces and peers without mounting watches", async (t) => {
  const hostA = await createHostFixture(t, { name: "Studio Mac" });
  const hostB = await createHostFixture(t, { name: "Mini Mac" });

  // Host A has TWO threads at the exact same filesystem path `/Users/dev/app`: one local, one remote SSH identity!
  hostA.relay.publishTasks(
    1,
    [
      { taskId: "t-local", title: "Local refactor\nsecret", project: "app", remote: false, status: "running", since: 100 },
      { taskId: "t-ssh", title: "SSH deploy", project: "app", remote: true, status: "done", since: 200 },
    ],
    {
      startTargets: [],
      models: [],
      peerThreads: [
        { threadId: "t-local", title: "Local refactor\u0007\nline", workspaceIdentity: "/Users/dev/app", project: "app", remote: false, status: "running", updatedAt: 1000 },
        { threadId: "t-ssh", title: "SSH deploy", workspaceIdentity: "remote:ssh:box:22:dev:/Users/dev/app", project: "app", remote: true, status: "done", updatedAt: 2000 },
      ],
    },
  );
  // Host B ALSO has a local thread at `/Users/dev/app`.
  hostB.relay.publishTasks(1, [{ taskId: "t-local", title: "Mini local thread", project: "app", remote: false, status: "approval", since: 300 }], {
    startTargets: [],
    models: [],
    peerThreads: [
      { threadId: "t-local", title: "Mini local thread", workspaceIdentity: "/Users/dev/app", project: "app", remote: false, status: "approval", updatedAt: 3000 },
    ],
  });

  const client = new PeerEnvironmentService({
    store: new PeerEnvironmentStore(join(hostA.home, "ro-client.json"), fakeEncryption),
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    machineName: () => "Laptop",
    interfaces: () => ({}),
    onChanged: () => {},
    probeTimeoutMs: 1500,
  });
  await client.initialize();
  t.after(() => client.stop());
  await client.act({ type: "setLinksEnabled", enabled: true });

  const startA = await hostA.controller.startPairing([], "read");
  await client.act({ type: "add", address: `https://127.0.0.1:${hostA.port}/#fp=${hostA.fingerprint}`, code: startA.pairing!.code, name: "Studio Mac", linkAccess: "read" });
  const startB = await hostB.controller.startPairing([], "read");
  await client.act({ type: "add", address: `https://127.0.0.1:${hostB.port}/#fp=${hostB.fingerprint}`, code: startB.pairing!.code, name: "Mini Mac", linkAccess: "read" });

  const [envA, envB] = client.getState().environments;
  const listA = await client.listRemoteThreadsReadOnly(envA!.id);
  const listB = await client.listRemoteThreadsReadOnly(envB!.id);

  assert.equal(listA.readOnly, true);
  assert.equal(listA.connected, true);
  assert.equal(listA.threads.length, 2, "local and remote workspaces at same path are never merged");
  assert.equal(listA.threads[0]!.threadId, "t-ssh", "newest updatedAt first");
  assert.equal(listA.threads[0]!.workspaceIdentity, `peer:${envA!.id}:remote:ssh:box:22:dev:/Users/dev/app`);
  assert.equal(listA.threads[1]!.workspaceIdentity, `peer:${envA!.id}:/Users/dev/app`);
  assert.equal(listA.threads[1]!.title.includes("\n"), false, "control chars sanitized");

  assert.equal(listB.threads.length, 1);
  assert.equal(listB.threads[0]!.workspaceIdentity, `peer:${envB!.id}:/Users/dev/app`);
  assert.notEqual(
    listA.threads[1]!.workspaceIdentity,
    listB.threads[0]!.workspaceIdentity,
    "identical local paths on two peer machines stay strictly separated by peer identity",
  );
  assert.equal(hostA.watchedSnapshots.every((ids) => ids.length === 0), true, "read-only browsing mounts zero task watches");
});

test("PeerEnvironmentService end-to-end: transitive client broker, explicit renewLink action, and topologyLinks query", async (t) => {
  const hostB = await createHostFixture(t, { name: "Broker Mac B" });
  const clientA = new PeerEnvironmentService({
    store: new PeerEnvironmentStore(join(hostB.home, "client-a.json"), fakeEncryption),
    logger: { info: () => {}, warn: () => {} },
    now: () => hostB.clock.value,
    machineName: () => "Machine A",
    interfaces: () => ({}),
    onChanged: () => {},
    probeTimeoutMs: 1500,
  });
  const clientC = new PeerEnvironmentService({
    store: new PeerEnvironmentStore(join(hostB.home, "client-c.json"), fakeEncryption),
    logger: { info: () => {}, warn: () => {} },
    now: () => hostB.clock.value,
    machineName: () => "Machine C",
    interfaces: () => ({}),
    onChanged: () => {},
    probeTimeoutMs: 1500,
  });
  await clientA.initialize();
  await clientC.initialize();
  t.after(() => {
    clientA.stop();
    clientC.stop();
  });
  await clientA.act({ type: "setLinksEnabled", enabled: true });
  await clientC.act({ type: "setLinksEnabled", enabled: true });

  // Machine A links to Machine B with full access.
  const startB = await hostB.controller.startPairing([], "full");
  await clientA.act({
    type: "add",
    address: `https://127.0.0.1:${hostB.port}/#fp=${hostB.fingerprint}`,
    code: startB.pairing!.code,
    name: "Broker Mac B",
    linkAccess: "full",
  });
  const envBId = clientA.getState().environments[0]!.id;

  // Machine A brokers a transitive 3-min limited pairing code on Machine B for Machine C.
  const brokered = await clientA.brokerTransitivePairing({
    viaEnvironmentId: envBId,
    purpose: "peer-link",
    linkAccess: "limited",
    targetLabel: "Machine C",
  });
  assert.equal(brokered.ok, true);
  if (!brokered.ok) return;
  assert.equal(brokered.viaEnvironmentId, envBId);
  assert.equal(brokered.linkCeiling, "limited");

  // Machine C pairs with Machine B using that brokered single-use code.
  await clientC.act({
    type: "add",
    address: `https://127.0.0.1:${hostB.port}/#fp=${hostB.fingerprint}`,
    code: brokered.code,
    name: "Broker Mac B",
    linkAccess: "limited",
  });
  assert.equal(clientC.getState().environments[0]!.connected, true);
  assert.equal(clientC.getState().environments[0]!.link?.access, "limited");

  // Explicit renewLink extends Machine A's active link forward.
  const expiryBefore = clientA.getState().environments[0]!.link!.expiresAt;
  hostB.clock.value += 5 * 24 * 60 * 60_000;
  const renewedState = await clientA.act({ type: "renewLink", environmentId: envBId });
  assert.ok(renewedState.environments[0]!.link!.expiresAt > expiryBefore);

  // Topology links query returns non-secret outgoing edges (empty array when host has no outgoing links wired).
  const topo = await clientA.query({ type: "topologyLinks" });
  assert.equal(topo.type, "topologyLinks");
  assert.ok(Array.isArray(topo.edges));
  assert.equal(clientA.outgoingLinkSummaries().length, 1);
  assert.equal(clientA.outgoingLinkSummaries()[0]!.name, "Broker Mac B");
});
