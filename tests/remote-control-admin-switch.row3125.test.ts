// Run with: pnpm exec tsx --test tests/remote-control-admin-switch.row3125.test.ts
// Row 3125 (specs/managed-policy.md, "Administrator switches"): with allowRemoteAccess:false the remote
// control listener binds loopback only, paired devices are dropped, pairing is refused and the state
// says so. The control run (switch not set) keeps the device and its token.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { checkServerIdentity } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";

const fakeEncryption = {
  encrypt: async (plaintext: string) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.slice("sealed:".length), "base64").toString(),
};
const INTERFACES = [
  { kind: "lan" as const, address: "192.168.1.5", interfaceName: "en0" },
  { kind: "loopback" as const, address: "127.0.0.1", interfaceName: "lo0" },
];

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === "object" && address ? address.port : 0;
}

function call(options: { port: number; ca: string; method?: string; path: string; token?: string; body?: unknown }): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = httpsRequest(
      {
        host: "127.0.0.1", port: options.port, method: options.method ?? "GET", path: options.path, ca: options.ca,
        checkServerIdentity: (_host, certificate) => checkServerIdentity("127.0.0.1", certificate),
        headers: { host: `127.0.0.1:${options.port}`, ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...(payload ? { "content-type": "application/json" } : {}) },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          let body: Record<string, unknown> = {};
          try { body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>; } catch {}
          resolve({ status: response.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function controllerFor(t: TestContext, filePath: string, allowed: boolean | undefined) {
  const relay = new RemoteControlRelay({
    now: Date.now, windowOrder: () => [1], sendWindowState: () => {}, sendAction: () => true, sendStart: () => true,
    sendArtifactRequest: () => true, sentMessages: () => [],
  });
  const controller = new RemoteControlController({
    store: new RemoteControlStore(filePath, fakeEncryption),
    relay,
    listInterfaces: () => INTERFACES,
    encryptionAvailable: async () => true,
    onStateChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    ...(allowed === undefined ? {} : { remoteAccessAllowed: async () => allowed }),
  });
  t.after(() => controller.shutdown());
  return controller;
}

test("allowRemoteAccess:false binds loopback only, drops paired devices and refuses pairing (row 3125)", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row3125-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const filePath = join(home, "remote-control.json");
  const port = await freePort();

  // Run 1 (no administrator): a device pairs on loopback and its token works.
  const first = controllerFor(t, filePath, undefined);
  await first.initialize();
  await first.configure({ enabled: true, address: "127.0.0.1", port });
  const ca = (JSON.parse(await readFile(filePath, "utf8")) as { certificatePem: string }).certificatePem;
  const state = await first.startPairing();
  const paired = await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: state.pairing!.code, deviceName: "Phone" } });
  assert.equal(paired.status, 200);
  const token = String(paired.body.token);
  assert.equal((await call({ port, ca, path: "/api/v1/session", token })).status, 200, "control: the paired token works");
  assert.equal(first.getState().devices.length, 1);
  assert.equal(first.getState().blockedByAdministrator, undefined);
  await first.shutdown();

  // The saved choice was a LAN address (as if chosen before the administrator's policy).
  const stored = JSON.parse(await readFile(filePath, "utf8")) as { config: { address: string } };
  stored.config.address = "192.168.1.5";
  await writeFile(filePath, JSON.stringify(stored));

  // Run 2: the administrator turned remote access off.
  const second = controllerFor(t, filePath, false);
  const blocked = await second.initialize();
  assert.equal(blocked.blockedByAdministrator, true);
  assert.equal(blocked.running, true, "it still listens, on this Mac only");
  assert.ok(blocked.url?.startsWith("https://127.0.0.1:"), blocked.url ?? "no url");
  assert.deepEqual(blocked.interfaces.map((option) => option.kind), ["loopback"], "no LAN address is offered");
  assert.equal(blocked.devices.length, 0, "paired devices are dropped");
  assert.equal((await call({ port, ca, path: "/api/v1/session", token })).status, 401, "the old token no longer works");
  await assert.rejects(() => second.startPairing(), /administrator/u);
});
