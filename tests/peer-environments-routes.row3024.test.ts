// Run with: pnpm exec tsx --test tests/peer-environments-routes.row3024.test.ts
// Rows 3024, 3064, 3063: ordered route failover over a real pinned-HTTPS listener, bounded probes,
// moving back to an earlier route, learned routes, and scoped grants enforced by the host.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RemoteControlState } from "../packages/shared/src/index.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { probeRouteOverHttps, RouteManager } from "../packages/desktop/src/main/peerEnvironments/peerRoutes.ts";
import { PeerEnvironmentService } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentService.ts";
import { PeerEnvironmentStore } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentStore.ts";
import type { EnvironmentRoute } from "../packages/shared/src/peer-environments.ts";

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

function call(options: { port: number; ca: string; method?: string; path: string; token?: string; body?: unknown }) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        ca: options.ca,
        headers: {
          host: `127.0.0.1:${options.port}`,
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
          } catch {}
          resolve({ status: response.statusCode ?? 0, body });
        });
      },
    );
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

async function startHost(t: TestContext, port: number, kind: "lan" | "tailscale" = "lan", forwardPort?: number) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-peer-env-"));
  const relay = new RemoteControlRelay({
    now: Date.now,
    windowOrder: () => [1],
    sendWindowState: () => {},
    sendAction: () => true,
    sendStart: () => true,
    sentMessages: () => [],
  });
  const controller = new RemoteControlController({
    store: new RemoteControlStore(join(home, "remote-control.json"), fakeEncryption),
    relay,
    listInterfaces: () => [{ kind, address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: (_state: RemoteControlState) => {},
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    uploadsPath: join(home, "uploads"),
  });
  await controller.initialize();
  t.after(async () => {
    await controller.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const state = await controller.configure({
    enabled: true, address: "127.0.0.1", port,
    ...(forwardPort ? { allowedHosts: [`127.0.0.1:${forwardPort}`] } : {}),
  });
  assert.equal(state.running, true);
  const stored = JSON.parse(await readFile(join(home, "remote-control.json"), "utf8")) as { certificatePem: string };
  const pair = async (scopes?: string[]) => {
    const started = await controller.startPairing(scopes);
    const code = started.pairing!.code;
    const paired = await call({ port: started.config.port, ca: stored.certificatePem, method: "POST", path: "/api/v1/pair", body: { code, deviceName: "Fixture client" } });
    assert.equal(paired.status, 200);
    return String(paired.body.token);
  };
  return { controller, ca: stored.certificatePem, fingerprint: state.fingerprint!.replace(/:/gu, "").toLowerCase(), pair, relay };
}

const route = (id: string, port: number, extra: Partial<EnvironmentRoute> = {}): EnvironmentRoute => ({
  id,
  kind: "lan",
  host: "127.0.0.1",
  port,
  source: "manual",
  ...extra,
});

test("routes: skips a refused and a silent route, uses the first that answers, then moves back", async (t) => {
  const deadPort = await freePort();
  const hostPort = await freePort();
  // A silent route: accepts the TCP connection and never answers.
  const sockets = new Set<import("node:net").Socket>();
  const silent: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const silentPort = (silent.address() as { port: number }).port;
  t.after(async () => {
    sockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  });

  const host = await startHost(t, hostPort);
  const token = await host.pair();
  let clock = 1_000_000;
  const changes: Array<string | null> = [];
  const manager = new RouteManager(
    [route("first", deadPort), route("silent", silentPort), route("third", hostPort)],
    {
      probe: probeRouteOverHttps,
      now: () => clock,
      token: () => token,
      fingerprint: host.fingerprint,
      probeTimeoutMs: 400,
      onRoutesChanged: () => {},
      onActiveChanged: (active) => changes.push(active?.routeId ?? null),
      newRouteId: () => randomUUID(),
    },
  );
  const started = Date.now();
  const connected = await manager.connect();
  assert.equal(connected?.routeId, "third");
  assert.ok(Date.now() - started < 3000, "the silent route is skipped after the bounded probe");
  assert.deepEqual(manager.attempts.map((attempt) => [attempt.routeId, attempt.ok]), [["first", false], ["silent", false], ["third", true]]);
  const view = manager.status();
  assert.equal(view.find((entry) => entry.routeId === "third")?.inUse, true);
  assert.ok(view.find((entry) => entry.routeId === "third")?.grant, "permissions are shown for the route in use");
  assert.equal(view.find((entry) => entry.routeId === "first")?.grant, undefined, "and for no other route");

  // The earlier route comes back: the host listens on it now. The periodic re-check is limited to once a minute.
  await host.controller.configure({ enabled: true, address: "127.0.0.1", port: deadPort });
  const before = manager.attempts.length;
  clock += 10_000;
  assert.equal(await manager.recheck("timer"), false, "a periodic re-check within a minute does not run");
  assert.equal(manager.attempts.length, before);
  assert.equal(await manager.recheck("network-change"), true, "a network change re-checks at once and moves back");
  assert.equal(manager.getActive()?.routeId, "first");
  clock += 61_000;
  assert.equal(await manager.recheck("timer"), false, "nothing earlier than the first route");
  assert.deepEqual(changes.slice(0, 2), ["third", "first"]);
});

test("routes: a wrong pinned fingerprint is refused, with the same request succeeding when it matches", async (t) => {
  const hostPort = await freePort();
  const host = await startHost(t, hostPort);
  const token = await host.pair();
  const wrong = await probeRouteOverHttps({ host: "127.0.0.1", port: hostPort, token, fingerprint: "00".repeat(32), timeoutMs: 1500 });
  assert.equal(wrong.ok, false);
  const right = await probeRouteOverHttps({ host: "127.0.0.1", port: hostPort, token, fingerprint: host.fingerprint, timeoutMs: 1500 });
  assert.equal(right.ok, true, JSON.stringify(right));
  const unpaired = await probeRouteOverHttps({ host: "127.0.0.1", port: hostPort, token: "orv1.x.y", fingerprint: host.fingerprint, timeoutMs: 1500 });
  assert.deepEqual(unpaired, { ok: false, error: "This device is not paired on that route." });
});

for (const kind of ["lan", "tailscale"] as const) {
  test(`routes: the forwarded HTTPS connection learns the advertised ${kind} address`, async (t) => {
    const hostPort = await freePort();
    const forwardPort = await freePort();
    const host = await startHost(t, hostPort, kind, forwardPort);
    let accepted = 0;
    const token = await host.pair();
    // An SSH-style forward: the saved route is the forwarded port, which leads to the host.
    const open = new Set<import("node:net").Socket>();
    const forward: Server = createServer((client) => {
      accepted += 1;
      const upstream = connect(hostPort, "127.0.0.1");
      open.add(client).add(upstream);
      client.pipe(upstream).pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
    });
    await new Promise<void>((resolve) => forward.listen(forwardPort, "127.0.0.1", resolve));
    t.after(async () => {
      open.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => forward.close(() => resolve()));
    });
    let saved: EnvironmentRoute[] = [];
    const manager = new RouteManager([route("forward", forwardPort, { kind: "ssh" })], {
      probe: probeRouteOverHttps,
      now: Date.now,
      token: () => token,
      fingerprint: host.fingerprint,
      probeTimeoutMs: 1500,
      onRoutesChanged: (routes) => (saved = routes),
      onActiveChanged: () => {},
      newRouteId: () => randomUUID(),
    });
    assert.equal((await manager.connect())?.routeId, "forward");
    assert.equal(accepted, 1);
    const learned = saved.filter((entry) => entry.source === "learned");
    assert.equal(learned.length, 1, "the host's direct address is learned");
    assert.equal(learned[0]?.learnedVia, "forward");
    assert.equal(learned[0]?.kind, kind);
    assert.equal(learned[0]?.host, "127.0.0.1");
    assert.equal(learned[0]?.port, hostPort);
  });
}

test("scoped grants: the host enforces them per request and reports the grant", async (t) => {
  const hostPort = await freePort();
  const host = await startHost(t, hostPort);
  const readOnly = await host.pair(["orchestration:read"]);
  const everything = await host.pair();
  const session = (token: string) => call({ port: hostPort, ca: host.ca, path: "/api/v1/session", token });
  const readSession = await session(readOnly);
  assert.deepEqual((readSession.body.grant as { scopes: string[] }).scopes, ["orchestration:read"]);
  assert.equal((readSession.body.grant as { includesAccessManagement: boolean }).includesAccessManagement, false);
  const allSession = await session(everything);
  assert.equal((allSession.body.grant as { scopes: string[] }).scopes.length, 16);
  assert.equal((allSession.body.grant as { includesAccessManagement: boolean }).includesAccessManagement, true);
  // Read is allowed, operate is refused for the narrow grant, and the same request succeeds for the full one.
  assert.equal((await call({ port: hostPort, ca: host.ca, path: "/api/v1/start-options", token: readOnly })).status, 200);
  const refused = await call({ port: hostPort, ca: host.ca, method: "POST", path: "/api/v1/tasks/x/actions", token: readOnly, body: { action: "stop" } });
  assert.equal(refused.status, 403);
  const allowed = await call({ port: hostPort, ca: host.ca, method: "POST", path: "/api/v1/tasks/x/actions", token: everything, body: { action: "stop" } });
  assert.notEqual(allowed.status, 403);
  await assert.rejects(() => host.controller.startPairing(["bogus:scope"]), /Unknown scope/u);
  void createHash;
});

test("scoped grants: re-pairing replaces the saved grant, reconnecting does not", async (t) => {
  const hostPort = await freePort();
  const host = await startHost(t, hostPort);
  const home = await mkdtemp(join(tmpdir(), "orvlet-peer-client-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const client = new PeerEnvironmentService({
    store: new PeerEnvironmentStore(join(home, "peer-environments.json"), fakeEncryption),
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    machineName: () => "Mac mini",
    interfaces: () => ({}),
    onChanged: () => {},
    probeTimeoutMs: 1500,
  });
  await client.initialize();
  t.after(() => client.stop());
  const pairWith = async (scopes: string[]) => {
    const started = await host.controller.startPairing(scopes);
    return client.act({ type: "add", address: `https://127.0.0.1:${hostPort}/#fp=${host.fingerprint}`, code: started.pairing!.code, name: "Host" });
  };
  const grantOf = () => client.getState().environments[0]!.routes.find((entry) => entry.inUse)!.grant!.scopes;
  await pairWith(["orchestration:read"]);
  assert.deepEqual(grantOf(), ["orchestration:read"]);
  await client.act({ type: "reconnect", environmentId: client.getState().environments[0]!.id });
  assert.deepEqual(grantOf(), ["orchestration:read"], "reconnecting keeps the saved grant");
  await pairWith(["orchestration:read", "orchestration:operate"]);
  assert.equal(client.getState().environments.length, 1, "the same host is not saved twice");
  assert.deepEqual(grantOf(), ["orchestration:read", "orchestration:operate"], "re-pairing replaces the grant");
});
