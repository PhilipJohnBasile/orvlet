// Row 3290 (specs/preview-loopback-tunnel.md): the macOS socket-owner check and the IPv6 collision probe on
// this Mac's real kernel. The production LoopbackTunnelManager forwards through a real Local Host preview
// tunnel (RemoteControlController, pinned HTTPS on 127.0.0.1). The owner check runs the real /usr/sbin/lsof.
// A peer listens on IPv6 loopback. A second process binds a wildcard port without listening.
// Run: pnpm exec tsx --test tests/preview-loopback-tunnel-owner.row3290.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { createFileBackedPreviewTunnelPolicySource } from "../packages/services/src/remote-control/previewTunnelServer.ts";
import { LoopbackTunnelManager, type PreviewSessionProxyLike } from "../packages/desktop/src/main/peerEnvironments/loopbackTunnelManager.ts";
import { defaultVerifyLocalOwner, verifyLocalOwnerOnDarwin } from "../packages/desktop/src/main/peerEnvironments/loopbackTunnelSocks.ts";

const darwin = process.platform === "darwin" ? {} : { skip: "macOS kernel check" };
const seal = { encrypt: async (text: string) => `s:${text}`, decrypt: async (text: string) => text.slice(2) };
const uid = process.getuid?.() ?? -1;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function pair(port: number, ca: string, code: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ code, deviceName: "Client Mac" });
    const request = httpsRequest({ host: "127.0.0.1", port, method: "POST", path: "/api/v1/pair", ca,
      headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", "content-length": String(body.length) } }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => (res.statusCode === 200 ? resolve((JSON.parse(text) as { token: string }).token) : reject(new Error(text))));
    });
    request.on("error", reject);
    request.end(body);
  });
}

/** A real Local Host with the preview tunnel on, one paired device, and a loopback web server behind it. */
async function startPeer(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row3290-"));
  const settingsFilePath = join(home, "setting.json");
  await writeFile(settingsFilePath, JSON.stringify({ enablePreviewTunnel: true }));
  const env = { ORVLET_MANAGED_POLICY_FILE: join(home, "m.json"), ORVLET_MANAGED_REQUIREMENTS_FILE: join(home, "r.json"), ORVLET_MANAGED_PREFERENCES_DIR: join(home, "p") };
  const controller = new RemoteControlController({
    store: new RemoteControlStore(join(home, "remote-control.json"), seal),
    relay: new RemoteControlRelay({ now: Date.now, windowOrder: () => [1], sendWindowState: () => {}, sendAction: () => true, sendStart: () => true, sentMessages: () => [] }),
    listInterfaces: () => [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    hostInfo: () => ({ name: "Peer Mac", version: "test" }),
    linksEnabled: () => true,
    previewTunnelPolicy: createFileBackedPreviewTunnelPolicySource({ settingsFilePath, policyReadOptions: { env, platform: "linux", packaged: false } }),
  });
  t.after(async () => {
    await controller.shutdown();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await controller.initialize();
  const port = await freePort();
  const started = await controller.configure({ enabled: true, address: "127.0.0.1", port });
  const ca = (JSON.parse(await readFile(join(home, "remote-control.json"), "utf8")) as { certificatePem: string }).certificatePem;
  const token = await pair(port, ca, (await controller.startPairing(["terminal:operate"])).pairing!.code);
  const hits: string[] = [];
  const web = createHttpServer((req, res) => { hits.push(req.url ?? ""); res.end("row3290-ok"); });
  await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
  t.after(() => void web.close());
  const target = { environmentId: "env", environmentName: "Build Mac", host: "127.0.0.1", port, fingerprint: started.fingerprint!.replace(/:/gu, "").toLowerCase(), token };
  return { hits, webPort: (web.address() as { port: number }).port, resolveTarget: (id: string) => (id === "env" ? target : null) };
}

function get(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path: "/row3290" }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve(text));
    });
    request.on("error", reject);
    request.end();
  });
}

/** A SOCKS5 CONNECT to localhost:<port>; resolves with the reply bytes the proxy sent. */
function socksConnect(proxyPort: number, targetPort: number): Promise<Buffer> {
  return new Promise((resolve) => {
    const socket = connect(proxyPort, "127.0.0.1");
    let received = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length === 2 && received[1] === 0x00) {
        const host = Buffer.from("localhost");
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([targetPort >> 8, targetPort & 255])]));
      }
      if (received.length >= 12 || (received.length >= 2 && received[1] === 0xff)) socket.destroy();
    });
    socket.on("close", () => resolve(received));
    socket.on("error", () => undefined);
    socket.write(Buffer.from([5, 1, 0]));
  });
}

test("real lsof: the connecting socket's owner is this user, another UID or a closed socket fails closed", darwin, async (t) => {
  const server = createServer();
  t.after(() => void server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const accepted = new Promise<Socket>((resolve) => server.once("connection", resolve));
  const client = connect((server.address() as { port: number }).port, "127.0.0.1");
  t.after(() => void client.destroy());
  const socket = await Promise.race([accepted, new Promise<never>((_, reject) => client.once("error", reject))]);
  t.after(() => void socket.destroy());
  const peer = { address: socket.remoteAddress!, port: socket.remotePort! };
  const listener = { address: socket.localAddress!, port: socket.localPort! };
  assert.equal(await verifyLocalOwnerOnDarwin(peer, listener, uid), true, "lsof names this user as the owner");
  assert.equal(await verifyLocalOwnerOnDarwin(peer, listener, uid + 1), false, "a different expected UID is refused");
  assert.equal(await defaultVerifyLocalOwner(socket), true, "the production default check accepts the same user");
  client.destroy();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await verifyLocalOwnerOnDarwin(peer, listener, uid), false, "a socket lsof no longer lists fails closed");
});

test("forward and SOCKS proxy run the real owner check before any tunnel traffic", darwin, async (t) => {
  const peer = await startPeer(t);
  const verdicts: boolean[] = [];
  const manager = new LoopbackTunnelManager({
    allowSameMachineLoopback: true,
    resolveTarget: peer.resolveTarget,
    verifyLocalOwner: async (socket) => {
      const verdict = await defaultVerifyLocalOwner(socket);
      verdicts.push(verdict);
      return verdict;
    },
  });
  t.after(() => manager.shutdown());
  const forward = await manager.openForward({ environmentId: "env", remotePort: peer.webPort, localPort: await freePort() });
  assert.equal(await get(forward.localPort), "row3290-ok");
  assert.deepEqual(verdicts, [true], "lsof verified the forward's client before dialing");
  const session: PreviewSessionProxyLike = { setProxy: async () => {}, closeAllConnections: async () => {}, webRequest: { onBeforeRequest: () => {} } };
  await manager.routePreviewSession({ environmentId: "env", session, tunnelled: true });
  const reply = await socksConnect(manager.getSocksListenerPort("env")!, peer.webPort);
  assert.equal(reply[3], 0x00, "SOCKS CONNECT succeeded");
  assert.deepEqual(verdicts, [true, true], "lsof verified the SOCKS client too");
});

test("a connection owned by another UID is closed: no SOCKS greeting, no forwarded byte", darwin, async (t) => {
  const peer = await startPeer(t);
  // Controlled boundary: no second macOS account here, so the real lsof answer is compared against a
  // different expected UID, which is what a socket of another user looks like to this check.
  const manager = new LoopbackTunnelManager({
    allowSameMachineLoopback: true,
    resolveTarget: peer.resolveTarget,
    verifyLocalOwner: (socket) => verifyLocalOwnerOnDarwin(
      { address: socket.remoteAddress!, port: socket.remotePort! },
      { address: socket.localAddress!, port: socket.localPort! },
      uid + 1,
    ),
  });
  t.after(() => manager.shutdown());
  const forward = await manager.openForward({ environmentId: "env", remotePort: peer.webPort, localPort: await freePort() });
  await assert.rejects(get(forward.localPort), "the forward closes the connection");
  const session: PreviewSessionProxyLike = { setProxy: async () => {}, closeAllConnections: async () => {}, webRequest: { onBeforeRequest: () => {} } };
  await manager.routePreviewSession({ environmentId: "env", session, tunnelled: true });
  const reply = await socksConnect(manager.getSocksListenerPort("env")!, peer.webPort);
  assert.deepEqual([...reply], [0x05, 0xff], "SOCKS refuses before reading a request");
  assert.deepEqual(peer.hits, [], "nothing reached the web server behind the tunnel");
});

/** Never serve on an external address. The wildcard case needs only the bind. */
async function occupyIPv6Port(t: TestContext, host: string, port: number): Promise<void> {
  const code = `require("net").createServer((s)=>s.destroy()).listen({host:${JSON.stringify(host)},port:${port},ipv6Only:true},()=>console.log("up"))`;
  const stdio = { stdio: ["ignore", "pipe", "inherit"] } as const;
  const bindOnly = [
    "import signal, socket, sys",
    "s = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)",
    "s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)",
    "s.bind(('::', int(sys.argv[1])))",
    "print('up', flush=True)",
    "signal.alarm(30)",
    "signal.pause()",
  ].join("\n");
  const child = host === "::"
    ? spawn("/usr/bin/python3", ["-I", "-B", "-c", bindOnly, String(port)], { stdio: [...stdio.stdio] })
    : spawn(process.execPath, ["-e", code], { stdio: [...stdio.stdio] });
  t.after(() => void child.kill("SIGKILL"));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once("data", () => resolve());
    child.once("exit", (status) => reject(new Error(`listener exited ${status}`)));
  });
}

for (const host of ["::1", "::"]) {
  test(`a port another process holds on [${host}] is not reused for the local forward`, darwin, async (t) => {
    const peer = await startPeer(t);
    const manager = new LoopbackTunnelManager({ allowSameMachineLoopback: true, resolveTarget: peer.resolveTarget });
    t.after(() => manager.shutdown());
    const shadowed = await freePort();
    await occupyIPv6Port(t, host, shadowed);
    const moved = await manager.openForward({ environmentId: "env", remotePort: shadowed });
    assert.notEqual(moved.localPort, shadowed, "the forward avoided the IPv6-shadowed port");
    const clear = await freePort();
    const same = await manager.openForward({ environmentId: "env", remotePort: clear });
    assert.equal(same.localPort, clear, "a port with no IPv6 listener keeps its number");
  });
}
