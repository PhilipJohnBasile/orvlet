// Run with: pnpm exec tsx --test tests/preview-loopback-tunnel.test.ts
// Local-first loopback preview tunnel & remote environment port forwarding
// (specs/preview-loopback-tunnel.md). Ephemeral 127.0.0.1:0 servers only — zero external network.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import type { RemoteControlState } from "../packages/shared/src/index.ts";
import {
  allowsPreviewTunnel,
  PREVIEW_TUNNEL_DISABLED_HEADER,
  PREVIEW_TUNNEL_PORT_REFUSED_HEADER,
  PREVIEW_TUNNEL_ROUTE,
  PREVIEW_TUNNEL_SEND_HIGH_WATER_BYTES,
  type PeerPortForward,
} from "../packages/shared/src/preview-tunnel.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import {
  createFileBackedPreviewTunnelPolicySource,
  type PreviewTunnelBackpressureEvent,
  type PreviewTunnelPolicySource,
} from "../packages/services/src/remote-control/previewTunnelServer.ts";
import {
  connectionOwnerFromProcTables,
  dialPinnedPreviewTunnel,
  LoopbackTunnelDialError,
  LoopbackTunnelManager,
  parseSocks5Connect,
  type PreviewSessionProxyLike,
} from "../packages/desktop/src/main/peerEnvironments/loopbackTunnelManager.ts";

const fakeEncryption = {
  encrypt: async (plaintext: string) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.slice("sealed:".length), "base64").toString(),
};

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === "object" && address ? address.port : 0;
}

function callHttps(options: {
  port: number;
  ca: string;
  method?: string;
  path: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
    const req = httpsRequest(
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
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function callHttp(options: {
  port: number;
  method?: string;
  path: string;
  body?: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : Buffer.from(options.body, "utf8");
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        headers: {
          ...(payload ? { "content-type": "text/plain", "content-length": String(payload.length) } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startMockHttpAndWsServer(t: TestContext): Promise<{ port: number }> {
  const httpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "x-mock-server": "orvlet-test" });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          body: Buffer.concat(chunks).toString("utf8"),
          customHeader: req.headers["x-test-client"] ?? null,
        }),
      );
    });
  });

  const wss = new WebSocketServer({ server: httpServer, path: "/hmr" });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "connected", protocol: "hmr-v1" }));
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        ws.send(Buffer.concat([Buffer.from("bin:"), Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)]));
      } else {
        ws.send(`echo:${String(data)}`);
      }
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  t.after(async () => {
    wss.clients.forEach((client) => client.terminate());
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });
  return { port };
}

async function startHostFixture(
  t: TestContext,
  options: {
    policy?: PreviewTunnelPolicySource;
    initialEnablePreviewTunnel?: boolean;
    highWaterMarkBytes?: number;
    onBackpressure?: (event: PreviewTunnelBackpressureEvent) => void;
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-preview-tunnel-"));
  const port = await freePort();
  const settingsFilePath = join(home, "setting.json");
  const managedSettingsPath = join(home, "managed-settings.json");
  const managedRequirementsPath = join(home, "managed-requirements.json");
  const managedPrefsDir = join(home, "managed-prefs");

  await writeFile(
    settingsFilePath,
    JSON.stringify({ enablePreviewTunnel: options.initialEnablePreviewTunnel ?? true }),
    "utf8",
  );

  const policyEnv = {
    ORVLET_MANAGED_POLICY_FILE: managedSettingsPath,
    ORVLET_MANAGED_REQUIREMENTS_FILE: managedRequirementsPath,
    ORVLET_MANAGED_PREFERENCES_DIR: managedPrefsDir,
  } as NodeJS.ProcessEnv;

  const filePolicy =
    options.policy ??
    createFileBackedPreviewTunnelPolicySource({
      settingsFilePath,
      policyReadOptions: { env: policyEnv, platform: "linux", packaged: false },
    });

  const relay = new RemoteControlRelay({
    now: Date.now,
    windowOrder: () => [1],
    sendWindowState: () => {},
    sendAction: () => true,
    sendStart: () => true,
    sentMessages: () => [],
  });

  const rcFilePath = join(home, "remote-control.json");
  const controller = new RemoteControlController({
    store: new RemoteControlStore(rcFilePath, fakeEncryption),
    relay,
    listInterfaces: () => [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: (_state: RemoteControlState) => {},
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    hostInfo: () => ({ name: "Peer Mac", version: "test" }),
    linksEnabled: () => true,
    previewTunnelPolicy: filePolicy,
    previewTunnelOptions: {
      ...(options.highWaterMarkBytes !== undefined ? { highWaterMarkBytes: options.highWaterMarkBytes } : {}),
      ...(options.onBackpressure ? { onBackpressure: options.onBackpressure } : {}),
    },
  });

  await controller.initialize();
  const started = await controller.configure({ enabled: true, address: "127.0.0.1", port });
  assert.equal(started.running, true);
  const stored = JSON.parse(await readFile(rcFilePath, "utf8")) as { certificatePem: string };
  const fingerprint = started.fingerprint!.replace(/:/gu, "").toLowerCase();

  t.after(async () => {
    await controller.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const pairDevice = async (deviceName: string, scopes?: string[]) => {
    const pairing = await controller.startPairing(scopes);
    const res = await callHttps({
      port,
      ca: stored.certificatePem,
      method: "POST",
      path: "/api/v1/pair",
      body: { code: pairing.pairing!.code, deviceName },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { token: string; device: { id: string; name: string } };
    return { token: body.token, id: body.device.id, name: body.device.name };
  };

  const pairLink = async (ceiling: "full" | "limited" | "read" = "full") => {
    const pairing = await controller.startPairing([], ceiling);
    const res = await callHttps({
      port,
      ca: stored.certificatePem,
      method: "POST",
      path: "/api/v1/pair",
      body: { code: pairing.pairing!.code, deviceName: "Linked Mac", link: { access: ceiling, machine: "Linked Mac" } },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { token: string; device: { id: string; name: string } };
    return { token: body.token, id: body.device.id, name: body.device.name };
  };

  return {
    home,
    port,
    ca: stored.certificatePem,
    fingerprint,
    controller,
    policy: filePolicy,
    settingsFilePath,
    managedSettingsPath,
    managedRequirementsPath,
    pairDevice,
    pairLink,
  };
}

function rawUpgradeAttempt(options: {
  port: number;
  ca: string;
  path: string;
  token?: string;
  upgradeHeader?: string;
  wsKey?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const key = options.wsKey ?? randomBytes(16).toString("base64");
    const req = httpsRequest({
      host: "127.0.0.1",
      port: options.port,
      method: "GET",
      path: options.path,
      ca: options.ca,
      headers: {
        host: `127.0.0.1:${options.port}`,
        connection: "Upgrade",
        upgrade: options.upgradeHeader ?? "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": key,
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve({ status: 101, headers: _res.headers, body: "" });
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

test("HTTP and WebSocket (HMR) traffic round-trips cleanly through LoopbackTunnelManager <-> PreviewTunnelServer", async (t) => {
  const mock = await startMockHttpAndWsServer(t);
  const host = await startHostFixture(t, { initialEnablePreviewTunnel: true });
  const device = await host.pairDevice("Client Mac", ["terminal:operate"]);

  const announcements: PeerPortForward[][] = [];
  const manager = new LoopbackTunnelManager({
    allowSameMachineLoopback: true,
    onForwardsChanged: (forwards) => announcements.push(forwards),
    resolveTarget: (id) =>
      id === "env-1"
        ? {
            environmentId: "env-1",
            environmentName: "Build Mac",
            host: "127.0.0.1",
            port: host.port,
            fingerprint: host.fingerprint,
            token: device.token,
          }
        : null,
  });
  t.after(() => manager.shutdown());

  // Open an explicit forward onto an ephemeral local port (distinct from mock.port so both run on 127.0.0.1).
  const localForwardPort = await freePort();
  const forward = await manager.openForward({
    environmentId: "env-1",
    remotePort: mock.port,
    localPort: localForwardPort,
  });
  assert.equal(forward.environmentId, "env-1");
  assert.equal(forward.remotePort, mock.port);
  assert.equal(forward.localPort, localForwardPort);
  assert.equal(forward.localUrl, `http://127.0.0.1:${localForwardPort}`);
  assert.equal(manager.listForwards().length, 1);
  assert.equal(announcements.length, 1);

  // Idempotent re-open returns the same forward without creating a duplicate.
  const reused = await manager.openForward({ environmentId: "env-1", remotePort: mock.port });
  assert.equal(reused.localPort, localForwardPort);
  assert.equal(manager.listForwards().length, 1);

  // 1. HTTP GET + POST round-trip through the local forward -> pinned HTTPS WS tunnel -> mock server.
  const getRes = await callHttp({
    port: localForwardPort,
    path: "/hello?tab=preview",
    headers: { "x-test-client": "orvlet-loopback" },
  });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers["x-mock-server"], "orvlet-test");
  assert.deepEqual(JSON.parse(getRes.body), {
    method: "GET",
    url: "/hello?tab=preview",
    body: "",
    customHeader: "orvlet-loopback",
  });

  const postRes = await callHttp({
    port: localForwardPort,
    method: "POST",
    path: "/submit",
    body: "payload-over-tunnel",
  });
  assert.equal(postRes.status, 200);
  assert.equal((JSON.parse(postRes.body) as { body: string }).body, "payload-over-tunnel");

  // 2. WebSocket (HMR-style) round-trip through the exact same local TCP forward!
  const ws = new WebSocket(`ws://127.0.0.1:${localForwardPort}/hmr`);
  t.after(() => ws.terminate());
  const messages: Array<string | Buffer> = [];
  await new Promise<void>((resolve, reject) => {
    ws.once("error", reject);
    ws.on("message", (data, isBinary) => {
      messages.push(isBinary ? Buffer.from(data as Buffer) : String(data));
      if (messages.length === 1) {
        ws.send("hot-reload-module");
      } else if (messages.length === 2) {
        ws.send(Buffer.from("010203", "hex"));
      } else if (messages.length === 3) {
        resolve();
      }
    });
  });
  assert.deepEqual(JSON.parse(String(messages[0])), { type: "connected", protocol: "hmr-v1" });
  assert.equal(messages[1], "echo:hot-reload-module");
  assert.equal((messages[2] as Buffer).toString("utf8"), "bin:\x01\x02\x03");

  // 3. mapPreviewUrl rewrites localhost:<mockPort> onto the active local ephemeral port.
  const mapped = await manager.mapPreviewUrl({
    environmentId: "env-1",
    url: `http://localhost:${mock.port}/dashboard?x=1#top`,
  });
  assert.equal(mapped.url, `http://127.0.0.1:${localForwardPort}/dashboard?x=1#top`);
  assert.equal(mapped.forward.localPort, localForwardPort);

  // 4. Closing the forward terminates active sockets and releases the local listener.
  const wsClosed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
  await manager.closeForward({ environmentId: "env-1", remotePort: mock.port });
  await wsClosed;
  assert.equal(manager.listForwards().length, 0);
  await assert.rejects(() => callHttp({ port: localForwardPort, path: "/" }));
});

test("routePreviewSession SOCKS5 loopback proxy routes localhost through tunnel and refuses non-loopback hosts", async (t) => {
  const mock = await startMockHttpAndWsServer(t);
  const host = await startHostFixture(t, { initialEnablePreviewTunnel: true });
  const device = await host.pairDevice("Client Mac", ["terminal:operate"]);

  const manager = new LoopbackTunnelManager({
    allowSameMachineLoopback: true,
    resolveTarget: (id) =>
      id === "env-socks"
        ? {
            environmentId: "env-socks",
            environmentName: "Peer",
            host: "127.0.0.1",
            port: host.port,
            fingerprint: host.fingerprint,
            token: device.token,
          }
        : null,
  });
  t.after(() => manager.shutdown());

  const proxyConfigs: unknown[] = [];
  let beforeRequestListener:
    | ((details: { url: string }, cb: (resp: { cancel?: boolean; redirectURL?: string }) => void) => void)
    | null = null;
  let closedCount = 0;

  const fakeSession: PreviewSessionProxyLike = {
    async setProxy(config) {
      proxyConfigs.push(config);
    },
    async closeAllConnections() {
      closedCount += 1;
    },
    webRequest: {
      onBeforeRequest(_filter, listener) {
        beforeRequestListener = listener ?? null;
      },
    },
  };

  await manager.routePreviewSession({ environmentId: "env-socks", session: fakeSession, tunnelled: true });
  const socksPort = manager.getSocksListenerPort("env-socks");
  assert.ok(socksPort && socksPort > 0);
  assert.deepEqual(proxyConfigs[0], {
    mode: "fixed_servers",
    proxyRules: `socks5://127.0.0.1:${socksPort}`,
    proxyBypassRules: "*,<-loopback>,169.254.0.0/16,fe80::/10",
  });
  assert.equal(closedCount, 1);

  // Verify 0.0.0.0 HTTP redirects to localhost and ws://0.0.0.0 cancels.
  assert.ok(beforeRequestListener);
  let httpRedirect: { cancel?: boolean; redirectURL?: string } = {};
  beforeRequestListener!({ url: `http://0.0.0.0:${mock.port}/app` }, (resp) => {
    httpRedirect = resp;
  });
  assert.equal(httpRedirect.redirectURL, `http://localhost:${mock.port}/app`);
  let wsCancel: { cancel?: boolean; redirectURL?: string } = {};
  beforeRequestListener!({ url: `ws://0.0.0.0:${mock.port}/hmr` }, (resp) => {
    wsCancel = resp;
  });
  assert.equal(wsCancel.cancel, true);

  // Real SOCKS5 CONNECT to localhost:<mock.port> succeeds and serves HTTP over the tunnel.
  const socksRequest = (hostName: string, targetPort: number) =>
    new Promise<{ replyCode: number; body: string }>((resolve, reject) => {
      const sock = netConnect({ host: "127.0.0.1", port: socksPort });
      let stage: "greeting" | "connect" | "http" = "greeting";
      let buf: Buffer = Buffer.alloc(0);
      sock.once("error", reject);
      sock.once("connect", () => {
        sock.write(Buffer.from([0x05, 0x01, 0x00]));
      });
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (stage === "greeting" && buf.length >= 2) {
          assert.equal(buf[0], 0x05);
          assert.equal(buf[1], 0x00);
          buf = buf.subarray(2);
          stage = "connect";
          const hostBuf = Buffer.from(hostName, "ascii");
          const portBuf = Buffer.alloc(2);
          portBuf.writeUInt16BE(targetPort, 0);
          sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
        } else if (stage === "connect" && buf.length >= 10) {
          const replyCode = buf[1]!;
          if (replyCode !== 0x00) {
            sock.destroy();
            resolve({ replyCode, body: "" });
            return;
          }
          buf = buf.subarray(10);
          stage = "http";
          sock.write(`GET /via-socks HTTP/1.1\r\nHost: localhost:${targetPort}\r\nConnection: close\r\n\r\n`);
        }
      });
      sock.on("end", () => {
        if (stage === "http") {
          resolve({ replyCode: 0x00, body: buf.toString("utf8") });
        }
      });
    });

  const okResp = await socksRequest("localhost", mock.port);
  assert.equal(okResp.replyCode, 0x00);
  assert.match(okResp.body, /"url":"\/via-socks"/u);

  // Non-loopback host is refused by SOCKS5 with REPLY_NOT_ALLOWED (0x02).
  const blockedResp = await socksRequest("example.com", 80);
  assert.equal(blockedResp.replyCode, 0x02);

  // Untunneling restores system proxy and clears onBeforeRequest.
  await manager.routePreviewSession({ environmentId: "env-socks", session: fakeSession, tunnelled: false });
  assert.deepEqual(proxyConfigs[1], { mode: "system" });
  assert.equal(beforeRequestListener, null);
});

test("servedPort loopback SSRF guard and invalid port validation refuse before upgrade", async (t) => {
  const host = await startHostFixture(t, { initialEnablePreviewTunnel: true });
  const device = await host.pairDevice("Client Mac", ["terminal:operate"]);

  // Tunneling to Orvlet's own listening port is refused with 403 + x-orvlet-tunnel-port-refused.
  const selfPortRes = await rawUpgradeAttempt({
    port: host.port,
    ca: host.ca,
    path: `${PREVIEW_TUNNEL_ROUTE}?port=${host.port}`,
    token: device.token,
  });
  assert.equal(selfPortRes.status, 403);
  assert.equal(selfPortRes.headers[PREVIEW_TUNNEL_PORT_REFUSED_HEADER], "1");

  // Invalid ports (< 1, > 65535, non-integer, missing) fail with HTTP 400.
  for (const badPath of [
    PREVIEW_TUNNEL_ROUTE,
    `${PREVIEW_TUNNEL_ROUTE}?port=0`,
    `${PREVIEW_TUNNEL_ROUTE}?port=-1`,
    `${PREVIEW_TUNNEL_ROUTE}?port=65536`,
    `${PREVIEW_TUNNEL_ROUTE}?port=abc`,
    `${PREVIEW_TUNNEL_ROUTE}?port=3000.5`,
  ]) {
    const res = await rawUpgradeAttempt({ port: host.port, ca: host.ca, path: badPath, token: device.token });
    assert.equal(res.status, 400, `expected 400 for ${badPath}, got ${res.status}`);
  }

  // Non-upgrade plain HTTP GET returns HTTP 400.
  const plainHttp = await callHttps({
    port: host.port,
    ca: host.ca,
    path: `${PREVIEW_TUNNEL_ROUTE}?port=3000`,
    token: device.token,
  });
  assert.equal(plainHttp.status, 400);
});

test("missing terminal:operate scope is refused with HTTP 403 (including linked environments)", async (t) => {
  const mock = await startMockHttpAndWsServer(t);
  const host = await startHostFixture(t, { initialEnablePreviewTunnel: true });

  const narrowDevice = await host.pairDevice("No Terminal Device", [
    "orchestration:read",
    "orchestration:operate",
    "preview:operate",
    "terminal:read",
    "filesystem:read",
  ]);
  const fullLink = await host.pairLink("full");

  const narrowRes = await rawUpgradeAttempt({
    port: host.port,
    ca: host.ca,
    path: `${PREVIEW_TUNNEL_ROUTE}?port=${mock.port}`,
    token: narrowDevice.token,
  });
  assert.equal(narrowRes.status, 403);
  assert.equal(narrowRes.headers[PREVIEW_TUNNEL_PORT_REFUSED_HEADER], undefined);
  assert.equal(narrowRes.headers[PREVIEW_TUNNEL_DISABLED_HEADER], undefined);
  assert.match(narrowRes.body, /terminal:operate/u);

  // Links never hold terminal:operate and must also be rejected with 403.
  const linkRes = await rawUpgradeAttempt({
    port: host.port,
    ca: host.ca,
    path: `${PREVIEW_TUNNEL_ROUTE}?port=${mock.port}`,
    token: fullLink.token,
  });
  assert.equal(linkRes.status, 403);

  // Unauthenticated caller gets 401.
  const unauthRes = await rawUpgradeAttempt({
    port: host.port,
    ca: host.ca,
    path: `${PREVIEW_TUNNEL_ROUTE}?port=${mock.port}`,
  });
  assert.equal(unauthRes.status, 401);
});

test("unreachable remote port fails pre-upgrade with x-orvlet-tunnel-port-refused", async (t) => {
  const host = await startHostFixture(t, { initialEnablePreviewTunnel: true });
  const device = await host.pairDevice("Client Mac", ["terminal:operate"]);
  const deadPort = await freePort();

  const res = await rawUpgradeAttempt({
    port: host.port,
    ca: host.ca,
    path: `${PREVIEW_TUNNEL_ROUTE}?port=${deadPort}`,
    token: device.token,
  });
  assert.equal(res.status, 403);
  assert.equal(res.headers[PREVIEW_TUNNEL_PORT_REFUSED_HEADER], "1");

  await assert.rejects(
    () =>
      dialPinnedPreviewTunnel({
        target: {
          environmentId: "env-1",
          environmentName: "Peer",
          host: "127.0.0.1",
          port: host.port,
          fingerprint: host.fingerprint,
          token: device.token,
        },
        remotePort: deadPort,
        timeoutMs: 3_000,
      }),
    (error: unknown) => error instanceof LoopbackTunnelDialError && error.code === "port-refused",
  );
});

test("pinned certificate mismatch is refused before sending Bearer token", async (t) => {
  const mock = await startMockHttpAndWsServer(t);
  const host = await startHostFixture(t, { initialEnablePreviewTunnel: true });
  const device = await host.pairDevice("Client Mac", ["terminal:operate"]);

  await assert.rejects(
    () =>
      dialPinnedPreviewTunnel({
        target: {
          environmentId: "env-1",
          environmentName: "Peer",
          host: "127.0.0.1",
          port: host.port,
          fingerprint: "00".repeat(32),
          token: device.token,
        },
        remotePort: mock.port,
        timeoutMs: 3_000,
      }),
    (error: unknown) => error instanceof LoopbackTunnelDialError && error.code === "certificate-mismatch",
  );
});

test("live managed-policy kill-switch immediately closes active open tunnel sockets and fails closed on unreadable policy", async (t) => {
  const mock = await startMockHttpAndWsServer(t);
  const host = await startHostFixture(t, { initialEnablePreviewTunnel: true });
  const device = await host.pairDevice("Client Mac", ["terminal:operate"]);

  // Open an active live tunnel connection to the mock server.
  const ws = await dialPinnedPreviewTunnel({
    target: {
      environmentId: "env-1",
      environmentName: "Peer",
      host: "127.0.0.1",
      port: host.port,
      fingerprint: host.fingerprint,
      token: device.token,
    },
    remotePort: mock.port,
    timeoutMs: 3_000,
  });
  t.after(() => ws.terminate());
  assert.equal(host.controller.previewTunnel.activeConnectionCount, 1);

  // Confirm live traffic flows while policy allows it.
  const firstReply = new Promise<string>((resolve) => {
    ws.once("message", (data) => resolve(Buffer.isBuffer(data) ? data.toString("utf8") : String(data)));
  });
  ws.send(Buffer.from(`GET /before-kill HTTP/1.1\r\nHost: localhost:${mock.port}\r\nConnection: keep-alive\r\n\r\n`), {
    binary: true,
  });
  assert.match(await firstReply, /\/before-kill/u);

  // Flip managed-requirements.json enablePreviewTunnel -> false on disk and let the live fs.watch
  // kill-switch terminate the open tunnel socket WITHOUT any manual notifyChanged() nudge!
  const closedPromise = new Promise<{ code: number }>((resolve) => {
    ws.once("close", (code) => resolve({ code }));
  });
  await writeFile(
    host.managedRequirementsPath,
    JSON.stringify({ version: 1, enablePreviewTunnel: false }),
    "utf8",
  );

  // Active tunnel connection MUST terminate automatically via the live filesystem watcher!
  const closed = await Promise.race([
    closedPromise,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("Active tunnel did not close on live fs.watch kill-switch")), 3_000)),
  ]);
  assert.equal(closed.code, 1008);
  assert.equal(host.controller.previewTunnel.activeConnectionCount, 0);

  // Subsequent tunnel attempts fail with 403 + x-orvlet-tunnel-disabled: 1.
  const disabledRes = await rawUpgradeAttempt({
    port: host.port,
    ca: host.ca,
    path: `${PREVIEW_TUNNEL_ROUTE}?port=${mock.port}`,
    token: device.token,
  });
  assert.equal(disabledRes.status, 403);
  assert.equal(disabledRes.headers[PREVIEW_TUNNEL_DISABLED_HEADER], "1");

  // Unreadable/corrupt managed-requirements.json also fails CLOSED even when user setting is true!
  await writeFile(host.managedRequirementsPath, "{ corrupt json", "utf8");
  await host.controller.refreshPreviewTunnelPolicy();
  const unreadableRes = await rawUpgradeAttempt({
    port: host.port,
    ca: host.ca,
    path: `${PREVIEW_TUNNEL_ROUTE}?port=${mock.port}`,
    token: device.token,
  });
  assert.equal(unreadableRes.status, 403);
  assert.equal(unreadableRes.headers[PREVIEW_TUNNEL_DISABLED_HEADER], "1");

  // Remove managed-requirements.json, then lock enablePreviewTunnel: false in managed-settings.json -> still disabled!
  await rm(host.managedRequirementsPath, { force: true });
  await writeFile(host.managedSettingsPath, JSON.stringify({ enablePreviewTunnel: false }), "utf8");
  await host.controller.refreshPreviewTunnelPolicy();
  const managedSettingDisabled = await rawUpgradeAttempt({
    port: host.port,
    ca: host.ca,
    path: `${PREVIEW_TUNNEL_ROUTE}?port=${mock.port}`,
    token: device.token,
  });
  assert.equal(managedSettingDisabled.status, 403);
  assert.equal(managedSettingDisabled.headers[PREVIEW_TUNNEL_DISABLED_HEADER], "1");
});

test("sharesLoopback detects same-machine loopback and openForward refuses loops by default", async (t) => {
  const host = await startHostFixture(t, { initialEnablePreviewTunnel: true });
  const device = await host.pairDevice("Client Mac", ["terminal:operate"]);

  const manager = new LoopbackTunnelManager({
    // Default allowSameMachineLoopback = false!
    resolveTarget: (id) =>
      id === "same-machine"
        ? {
            environmentId: "same-machine",
            environmentName: "Same Mac",
            host: "127.0.0.1",
            port: host.port,
            fingerprint: host.fingerprint,
            token: device.token,
          }
        : null,
  });
  t.after(() => manager.shutdown());

  assert.equal(await manager.sharesLoopback("same-machine"), true);
  await assert.rejects(
    () => manager.openForward({ environmentId: "same-machine", remotePort: 3000 }),
    /already reaches it/u,
  );
});

test("backpressure pauses upstream stream at 1 MiB high-water mark and resumes cleanly without data loss", async (t) => {
  const TOTAL_BYTES = 4 * 1024 * 1024; // 4 MiB payload > 1 MiB high-water mark
  const sourcePayload = randomBytes(TOTAL_BYTES);
  const expectedSha256 = createHash("sha256").update(sourcePayload).digest("hex");

  // Fast local producer writing 4 MiB in 64 KiB chunks as soon as a tunnel connects.
  const producerSockets = new Set<Socket>();
  const producerServer: NetServer = createNetServer((socket) => {
    producerSockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => producerSockets.delete(socket));
    let offset = 0;
    const chunkSize = 64 * 1024;
    const push = () => {
      while (offset < sourcePayload.length) {
        const slice = sourcePayload.subarray(offset, Math.min(offset + chunkSize, sourcePayload.length));
        offset += slice.length;
        if (!socket.write(slice)) {
          socket.once("drain", push);
          return;
        }
      }
      socket.end();
    };
    push();
  });
  await new Promise<void>((resolve) => producerServer.listen(0, "127.0.0.1", resolve));
  const producerPort = (producerServer.address() as { port: number }).port;
  t.after(async () => {
    producerSockets.forEach((s) => s.destroy());
    await new Promise<void>((resolve) => producerServer.close(() => resolve()));
  });

  const backpressureEvents: PreviewTunnelBackpressureEvent[] = [];
  const host = await startHostFixture(t, {
    initialEnablePreviewTunnel: true,
    highWaterMarkBytes: PREVIEW_TUNNEL_SEND_HIGH_WATER_BYTES,
    onBackpressure: (event) => backpressureEvents.push(event),
  });
  const device = await host.pairDevice("Slow Client", ["terminal:operate"]);

  const ws = await dialPinnedPreviewTunnel({
    target: {
      environmentId: "env-bp",
      environmentName: "Peer",
      host: "127.0.0.1",
      port: host.port,
      fingerprint: host.fingerprint,
      token: device.token,
    },
    remotePort: producerPort,
    timeoutMs: 5_000,
  });
  t.after(() => ws.terminate());

  // Attach message listener before pausing so frames arriving during handshake/pause are never dropped.
  const receivedChunks: Buffer[] = [];
  const finished = new Promise<void>((resolve, reject) => {
    ws.on("message", (data) => {
      receivedChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    });
    ws.once("close", () => resolve());
    ws.once("error", reject);
  });

  // Deliberately pause the client's underlying TLS socket so the server's send buffer fills past 1 MiB.
  const underlying = (ws as unknown as { _socket?: Socket })._socket;
  assert.ok(underlying, "expected underlying socket on ws client");
  underlying.pause();

  // Wait briefly for server send buffer to exceed 1 MiB and trigger upstream pause.
  const waitForPause = async () => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (backpressureEvents.some((event) => event.direction === "upstream-to-client" && event.action === "pause")) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };
  await waitForPause();
  assert.ok(
    backpressureEvents.some(
      (event) =>
        event.direction === "upstream-to-client" &&
        event.action === "pause" &&
        event.bufferedBytes >= PREVIEW_TUNNEL_SEND_HIGH_WATER_BYTES,
    ),
    `expected upstream-to-client pause >= 1 MiB, saw: ${JSON.stringify(backpressureEvents)}`,
  );

  // Resume reading and verify every single byte of the 4 MiB stream arrives intact + resume fired!
  underlying.resume();
  await finished;

  const actualBuffer = Buffer.concat(receivedChunks);
  assert.equal(actualBuffer.length, TOTAL_BYTES, "all 4 MiB must arrive without loss");
  assert.equal(createHash("sha256").update(actualBuffer).digest("hex"), expectedSha256, "payload checksum must match");
  assert.ok(
    backpressureEvents.some((event) => event.direction === "upstream-to-client" && event.action === "resume"),
    "expected upstream-to-client resume event after drain",
  );
});

test("pure policy and SOCKS5/proc helpers enforce strict fail-closed boundaries", () => {
  // Policy helper checks.
  assert.deepEqual(allowsPreviewTunnel({ settings: { enablePreviewTunnel: false } }), {
    allowed: false,
    reason: "setting-off",
  });
  assert.deepEqual(allowsPreviewTunnel({ settings: { enablePreviewTunnel: true } }), {
    allowed: true,
    reason: "allowed",
  });
  assert.deepEqual(
    allowsPreviewTunnel({
      settings: { enablePreviewTunnel: true },
      managedRequirements: { version: 1, enablePreviewTunnel: false },
    }),
    { allowed: false, reason: "managed-policy-disabled" },
  );
  assert.deepEqual(
    allowsPreviewTunnel({
      settings: { enablePreviewTunnel: true },
      managedPolicyError: "unreadable",
    }),
    { allowed: false, reason: "policy-unreadable" },
  );
  assert.deepEqual(
    allowsPreviewTunnel({
      settings: { enablePreviewTunnel: true },
      settingsUnreadable: true,
    }),
    { allowed: false, reason: "settings-unreadable" },
  );

  // SOCKS5 CONNECT parser: accepts IPv4 127.0.0.1, IPv6 ::1, localhost; refuses public IP.
  const ipv4Loopback = Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x0b, 0xb8]); // port 3000
  assert.deepEqual(parseSocks5Connect(ipv4Loopback), { ok: true, port: 3000 });
  const ipv4Public = Buffer.from([0x05, 0x01, 0x00, 0x01, 8, 8, 8, 8, 0x00, 0x50]);
  assert.deepEqual(parseSocks5Connect(ipv4Public), { ok: false, replyCode: 0x02 });
  const ipv6Loopback = Buffer.from([0x05, 0x01, 0x00, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x14, 0x35]);
  assert.deepEqual(parseSocks5Connect(ipv6Loopback), { ok: true, port: 5173 });

  // Linux /proc/net/tcp UID ownership check.
  const sampleTable = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:C350 0100007F:0BB8 01 00000000:00000000 00:00000000 00000000  1000        0 12345",
  ].join("\n");
  assert.equal(
    connectionOwnerFromProcTables([sampleTable], { address: "127.0.0.1", port: 50_000 }, { address: "127.0.0.1", port: 3000 }),
    1000,
  );
});
