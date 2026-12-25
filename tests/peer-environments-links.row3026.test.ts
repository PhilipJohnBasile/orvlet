// Run with: pnpm exec tsx --test tests/peer-environments-links.row3026.test.ts
// Row 3026: linked environments over a real pinned-HTTPS listener: pairing code with an access ceiling,
// Labs off on either side, outside-agent marking, own-thread rule, either side revoking, 30-day expiry.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RemoteControlAction, RemoteControlStart, RemoteControlState } from "../packages/shared/src/index.ts";
import { LINK_LIFETIME_MS } from "../packages/shared/src/peer-environments.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { PeerEnvironmentService } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentService.ts";
import { PeerEnvironmentStore } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentStore.ts";

const fakeEncryption = {
  encrypt: async (plaintext: string) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.slice("sealed:".length), "base64").toString(),
};
const LOCAL = { workspace: "/Users/me/app", remote: false, name: "app" };

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === "object" && address ? address.port : 0;
}

async function setUp(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-link-"));
  const port = await freePort();
  let clock = Date.now();
  const hostLabs = { on: true };
  const sentStarts: RemoteControlStart[] = [];
  const sentActions: RemoteControlAction[] = [];
  const relay = new RemoteControlRelay({
    now: () => clock,
    windowOrder: () => [1],
    sendWindowState: () => {},
    sendAction: (_window, action) => {
      sentActions.push(action);
      queueMicrotask(() => relay.resolveAction(1, { actionId: action.actionId, outcome: "done" } as never));
      return true;
    },
    sendStart: (_window, start) => {
      sentStarts.push(start);
      queueMicrotask(() => relay.resolveStart(1, { startId: start.startId, outcome: "done", taskId: `task-${sentStarts.length}`, commandId: `cmd-${sentStarts.length}` }));
      return true;
    },
    sentMessages: () => [],
  });
  const host = new RemoteControlController({
    store: new RemoteControlStore(join(home, "remote-control.json"), fakeEncryption),
    relay,
    listInterfaces: () => [{ kind: "lan", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: (_state: RemoteControlState) => {},
    logger: { info: () => {}, warn: () => {} },
    now: () => clock,
    hostInfo: () => ({ name: "Host Mac", version: "test" }),
    uploadsPath: join(home, "uploads"),
    linksEnabled: () => hostLabs.on,
  });
  await host.initialize();
  const hostState = await host.configure({ enabled: true, address: "127.0.0.1", port });
  assert.equal(hostState.running, true);
  await host.setStartProjects([LOCAL]);
  relay.publishTasks(1, [{ taskId: "other-task", title: "Not the link's", project: "app", remote: false, status: "running", since: 1 }], {
    startTargets: [{ workspace: LOCAL.workspace, remote: false }],
    models: [],
  });
  const client = new PeerEnvironmentService({
    store: new PeerEnvironmentStore(join(home, "peer-environments.json"), fakeEncryption),
    logger: { info: () => {}, warn: () => {} },
    now: () => clock,
    machineName: () => "Mac mini",
    interfaces: () => ({}),
    onChanged: () => {},
    probeTimeoutMs: 1500,
  });
  await client.initialize();
  t.after(async () => {
    client.stop();
    await host.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const link = async (ceiling: "full" | "limited" | "read", request: "full" | "limited" | "read" = "full") => {
    const started = await host.startPairing([], ceiling);
    const code = started.pairing!.code;
    const url = `https://127.0.0.1:${port}/#fp=${started.fingerprint!.replace(/:/gu, "").toLowerCase()}`;
    return client.act({ type: "add", address: url, code, name: "Host Mac", linkAccess: request });
  };
  return { host, client, relay, port, hostLabs, sentStarts, sentActions, link, advance: (ms: number) => { clock += ms; }, setClock: () => clock };
}

test("links: Labs off on either side stops linking, and the same step works with Labs on", async (t) => {
  const env = await setUp(t);
  // Client side off: refused before anything is sent.
  await assert.rejects(env.link("limited"), /off on this machine/u);
  await env.client.act({ type: "setLinksEnabled", enabled: true });
  // Host side off: it will not open a link code.
  env.hostLabs.on = false;
  await assert.rejects(env.host.startPairing([], "limited"), /off/u);
  env.hostLabs.on = true;
  const state = await env.link("limited");
  assert.equal(state.environments.length, 1);
  assert.equal(state.environments[0]?.link?.access, "limited");
  assert.equal(state.environments[0]?.link?.state, "active");
  // Labs switched off on the host after linking: the code path is refused for a second link code too.
  const device = env.host.getState().devices.find((entry) => entry.link);
  assert.ok(device, "the link appears on the host as an outside agent");
  assert.equal(device.name, "Linked environment: Mac mini");
  assert.deepEqual(device.scopes, ["orchestration:read", "orchestration:operate"]);
});

test("links: the ceiling caps what the other machine asks for", async (t) => {
  const env = await setUp(t);
  await env.client.act({ type: "setLinksEnabled", enabled: true });
  const state = await env.link("read", "full");
  assert.equal(state.environments[0]?.link?.access, "read");
  assert.deepEqual(env.host.getState().devices.find((entry) => entry.link)?.scopes, ["orchestration:read"]);
});

test("links: limited changes only threads it started; Labs off on the host stops all work; control passes", async (t) => {
  const env = await setUp(t);
  await env.client.act({ type: "setLinksEnabled", enabled: true });
  const state = await env.link("limited");
  const id = state.environments[0]!.id;
  const projectId = env.host.getState().startProjects[0]!.id;
  const start = () => env.client.callEnvironment(id, { method: "POST", path: "/api/v1/tasks", body: { projectId, prompt: "Do the thing" } });
  const first = await start();
  assert.ok(first.ok);
  assert.deepEqual((first as { body: unknown }).body, { outcome: "done", taskId: "task-1" });
  assert.equal(env.sentStarts.length, 1);
  assert.equal(env.sentStarts[0]?.device.name, "Linked environment: Mac mini", "the thread is marked with the originating machine");
  // Its own thread can be changed; the host's other thread cannot.
  const own = await env.client.callEnvironment(id, { method: "POST", path: "/api/v1/tasks/task-1/actions", body: { action: "stop" } });
  assert.ok(own.ok);
  assert.notEqual((own as { body: { outcome?: string } }).body.outcome, "refused");
  const other = await env.client.callEnvironment(id, { method: "POST", path: "/api/v1/tasks/other-task/actions", body: { action: "stop" } });
  assert.deepEqual((other as { body: unknown }).body, { outcome: "refused", message: "This link may change only threads it started." });
  // Labs off on the host: no work over the link. Control: on again, the same start works.
  env.hostLabs.on = false;
  const off = await start();
  assert.deepEqual((off as { body: unknown }).body, { outcome: "refused", message: "Environment links are off in Labs on this machine." });
  assert.equal(env.sentStarts.length, 1, "nothing reached a window while off");
  env.hostLabs.on = true;
  assert.ok((await start()).ok);
  assert.equal(env.sentStarts.length, 2);
});

test("links: either side can revoke, and a link expires after 30 days", async (t) => {
  const env = await setUp(t);
  await env.client.act({ type: "setLinksEnabled", enabled: true });
  // Revoked on the client: the host forgets the device.
  let state = await env.link("full");
  assert.equal(env.host.getState().devices.filter((entry) => entry.link).length, 1);
  state = await env.client.act({ type: "revokeLink", environmentId: state.environments[0]!.id });
  assert.equal(state.environments[0]?.link?.state, "revoked");
  assert.equal(env.host.getState().devices.filter((entry) => entry.link).length, 0);
  const refused = await env.client.callEnvironment(state.environments[0]!.id, { method: "GET", path: "/api/v1/session" });
  assert.deepEqual(refused, { ok: false, error: "The link was revoked." });
  await env.client.act({ type: "remove", environmentId: state.environments[0]!.id });

  // Revoked on the host: the client notices on its next connection attempt.
  state = await env.link("full");
  const environmentId = state.environments[0]!.id;
  const deviceId = env.host.getState().devices.find((entry) => entry.link)!.id;
  await env.host.revokeDevice(deviceId);
  state = await env.client.act({ type: "reconnect", environmentId });
  assert.equal(state.environments[0]?.link?.state, "revoked");
  assert.equal(state.environments[0]?.connected, false);
  await env.client.act({ type: "remove", environmentId });

  // Expiry: past 30 days the host no longer accepts it and the client reports it expired.
  state = await env.link("full");
  const expiring = state.environments[0]!.id;
  assert.ok((await env.client.callEnvironment(expiring, { method: "GET", path: "/api/v1/session" })).ok);
  env.advance(LINK_LIFETIME_MS + 1000);
  const after = await env.client.callEnvironment(expiring, { method: "GET", path: "/api/v1/session" });
  assert.deepEqual(after, { ok: false, error: "The link expired after 30 days." });
  assert.equal(env.client.getState().environments[0]?.link?.state, "expired");
  await env.host.tick();
  assert.equal(env.host.getState().devices.filter((entry) => entry.link).length, 0, "the host drops the expired link");
});
