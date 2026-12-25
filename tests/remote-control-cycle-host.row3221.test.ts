// Run with: pnpm exec tsx --test tests/remote-control-cycle-host.row3221.test.ts
// Row 3221 cycle host (specs/remote-control.md, "Cycle host"): two real loopback hosts (their own
// controllers, listeners and task relays over pinned HTTPS, in the row 3068 style), a real peer
// client on the serving Mac, and a phone paired only to the serving Mac. No reader is injected:
// the second host's tasks arrive through its own listener and this Mac's sealed peer token.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RemoteControlAction, RemoteControlState, RemoteControlTaskDetailReport, RemoteTaskSummary } from "../packages/shared/src/index.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { REMOTE_CONTROL_WEB_ASSETS } from "../packages/desktop/src/main/remoteControl/remoteControlWebAssets.ts";
import { PeerEnvironmentService } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentService.ts";
import { PeerEnvironmentStore } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentStore.ts";
import { createPeerPhoneHosts } from "../packages/desktop/src/main/peerEnvironments/peerPhoneHosts.ts";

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

interface Reply { status: number; body: Record<string, unknown> }

function call(options: { port: number; ca: string; method?: string; path: string; token?: string; body?: unknown }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
    const request = httpsRequest(
      {
        host: "127.0.0.1", port: options.port, method: options.method ?? "GET", path: options.path, ca: options.ca,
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
          try { body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>; } catch { body = {}; }
          resolve({ status: response.statusCode ?? 0, body });
        });
      },
    );
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

const summary = (taskId: string, title: string): RemoteTaskSummary =>
  ({ taskId, title, project: "orvlet", remote: false, status: "done", since: 1 });

const detailReport = (taskId: string, title: string, text: string): RemoteControlTaskDetailReport => ({
  taskId,
  detail: { taskId, title, status: "done", canStop: false, canReply: true, items: [{ kind: "assistant", id: 1, text, streaming: false, at: 1 }], olderItemsOmitted: false, pending: null },
});

async function makeHost(t: TestContext, home: string, name: string, tasks: RemoteTaskSummary[], peerHosts?: ReturnType<typeof createPeerPhoneHosts>) {
  await mkdir(home, { recursive: true });
  const port = await freePort();
  const sentActions: RemoteControlAction[] = [];
  let controller: RemoteControlController;
  const relay = new RemoteControlRelay({
    now: Date.now,
    windowOrder: () => [1],
    sendWindowState: () => {},
    sendAction: (_windowId, action) => {
      sentActions.push(action);
      queueMicrotask(() => relay.resolveAction(1, { actionId: action.actionId, outcome: "done" }));
      return true;
    },
    sendStart: () => true,
    sentMessages: () => controller.sentMessages(),
  });
  controller = new RemoteControlController({
    store: new RemoteControlStore(join(home, "remote-control.json"), fakeEncryption),
    relay,
    listInterfaces: () => [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: (_state: RemoteControlState) => {},
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    hostInfo: () => ({ name, version: "test" }),
    uploadsPath: join(home, "uploads"),
    ...(peerHosts ? { peerHosts } : {}),
  });
  await controller.initialize();
  t.after(() => controller.shutdown());
  const state = await controller.configure({ enabled: true, address: "127.0.0.1", port });
  assert.equal(state.running, true, `${name} listens`);
  const stored = JSON.parse(await readFile(join(home, "remote-control.json"), "utf8")) as { certificatePem: string };
  relay.setActive(true);
  relay.publishTasks(1, tasks);
  const pairPhone = async (scopes: string[] | undefined, deviceName: string) => {
    const pairing = await controller.startPairing(scopes);
    assert.ok(pairing.pairing, "pairing opens");
    const paired = await call({ port, ca: stored.certificatePem, method: "POST", path: "/api/v1/pair", body: { code: pairing.pairing.code, deviceName } });
    assert.equal(paired.status, 200, `phone pairs to ${name}`);
    return String(paired.body.token);
  };
  return { controller, relay, port, ca: stored.certificatePem, sentActions, pairPhone, name };
}

async function setUp(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-cycle-host-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const peerClient = new PeerEnvironmentService({
    store: new PeerEnvironmentStore(join(home, "a", "peer-environments.json"), fakeEncryption),
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    machineName: () => "Mac-A",
    interfaces: () => ({}),
    onChanged: () => {},
    probeTimeoutMs: 3000,
  });
  await mkdir(join(home, "a"), { recursive: true });
  await peerClient.initialize();
  t.after(() => peerClient.stop());
  const hostB = await makeHost(t, join(home, "b"), "Host B", [summary("task-b1", "Task on host B")]);
  const hostC = await makeHost(t, join(home, "c"), "Host C", [summary("task-c1", "Task on host C")]);
  const hostA = await makeHost(t, join(home, "a"), "Host A", [summary("task-a1", "Task on host A")], createPeerPhoneHosts(peerClient));
  const addPeer = async (host: typeof hostB, scopes: string[] | undefined, name: string) => {
    const started = await host.controller.startPairing(scopes);
    assert.ok(started.pairing && started.fingerprint, "the host opens pairing for this Mac");
    const state = await peerClient.act({
      type: "add",
      address: `https://127.0.0.1:${host.port}/#fp=${started.fingerprint.replace(/:/gu, "").toLowerCase()}`,
      code: started.pairing.code,
      name,
    });
    const environment = state.environments.find((entry) => entry.name === name);
    assert.ok(environment?.connected, `${name} connects over its pinned route`);
    return environment.id;
  };
  const get = (token: string, path: string) => call({ port: hostA.port, ca: hostA.ca, path, token });
  return { home, peerClient, hostA, hostB, hostC, addPeer, get };
}

test("cycle host: session lists a connected peer only when both grants read, and its tasks come from that host", async (t) => {
  const env = await setUp(t);
  const phone = await env.hostA.pairPhone(undefined, "Cycle phone");
  // Single host: no peer saved yet, so the list is only this Mac.
  let session = await env.get(phone, "/api/v1/session");
  assert.deepEqual(session.body.hosts, [{ id: "local", name: "Host A" }], "single-host session lists only this Mac");
  const idB = await env.addPeer(env.hostB, undefined, "Host B");
  const idC = await env.addPeer(env.hostC, ["diagnostics:read"], "Host C");
  session = await env.get(phone, "/api/v1/session");
  assert.deepEqual(session.body.hosts, [{ id: "local", name: "Host A" }, { id: idB, name: "Host B" }],
    "host B is listed; host C is not, because this Mac holds no orchestration:read there");
  assert.doesNotMatch(JSON.stringify(session.body), /orv1\./u, "no peer token reaches the phone");
  const local = await env.get(phone, "/api/v1/tasks");
  assert.deepEqual((local.body.tasks as Array<{ title: string }>).map((task) => task.title), ["Task on host A"]);
  const remote = await env.get(phone, `/api/v1/tasks?host=${idB}`);
  assert.equal(remote.status, 200);
  assert.deepEqual((remote.body.tasks as Array<{ title: string }>).map((task) => task.title), ["Task on host B"],
    "the other host's tasks, not a relabelled local cycle and never merged");
  assert.equal((await env.get(phone, `/api/v1/tasks?host=${idC}`)).status, 403, "an ungranted host refuses a typed request, palette or not");
  assert.equal((await env.get(phone, "/api/v1/tasks?host=no-such-host")).status, 404);
  // Detail and an action reach host B's window, and only there.
  await env.get(phone, `/api/v1/tasks/task-b1?host=${idB}`);
  env.hostB.relay.publishDetail(1, detailReport("task-b1", "Task on host B", "detail from host B"));
  const detail = await env.get(phone, `/api/v1/tasks/task-b1?host=${idB}`);
  assert.equal(detail.body.state, "ready");
  assert.match(JSON.stringify(detail.body), /detail from host B/u);
  const acted = await call({ port: env.hostA.port, ca: env.hostA.ca, method: "POST", path: `/api/v1/tasks/task-b1/actions?host=${idB}`, token: phone, body: { action: "reply", text: "hello host B" } });
  assert.equal(acted.body.outcome, "done");
  assert.equal(env.hostB.sentActions.length, 1, "host B's window received the reply");
  assert.equal(env.hostA.sentActions.length, 0, "this Mac's window did not");
  const uploads = await call({ port: env.hostA.port, ca: env.hostA.ca, method: "POST", path: `/api/v1/tasks/task-b1/actions?host=${idB}`, token: phone, body: { action: "reply", text: "with a file", uploads: [{ uploadId: "123e4567-e89b-12d3-a456-426614174000" }] } });
  assert.equal(uploads.body.outcome, "refused", "uploads staged on this Mac cannot be sent to another host");
  assert.equal(env.hostB.sentActions.length, 1, "nothing else reached host B");
});

test("cycle host: a device without orchestration:read gets no peer and cannot relay around the palette", async (t) => {
  const env = await setUp(t);
  const idB = await env.addPeer(env.hostB, undefined, "Host B");
  const restricted = await env.hostA.pairPhone(["filesystem:read"], "Restricted phone");
  const session = await env.get(restricted, "/api/v1/session");
  assert.deepEqual(session.body.hosts, [{ id: "local", name: "Host A" }], "the peer is not listed for a device that may not read tasks");
  assert.equal((await env.get(restricted, `/api/v1/tasks?host=${idB}`)).status, 403);
  assert.equal((await env.get(restricted, "/api/v1/tasks")).status, 403);
});

test("cycle host: when the target revokes this Mac, the phone is refused there but stays paired here", async (t) => {
  const env = await setUp(t);
  const phone = await env.hostA.pairPhone(undefined, "Cycle phone");
  const idB = await env.addPeer(env.hostB, undefined, "Host B");
  assert.equal((await env.get(phone, `/api/v1/tasks?host=${idB}`)).status, 200);
  const macDevice = env.hostB.controller.devices().find((device) => device.name.includes("Mac-A"));
  assert.ok(macDevice, "host B knows this Mac as a paired device");
  await env.hostB.controller.revokeDevice(macDevice.id);
  const refused = await env.get(phone, `/api/v1/tasks?host=${idB}`);
  assert.equal(refused.status, 403, "the target's refusal is never the phone's own 401");
  assert.equal((await env.get(phone, "/api/v1/session")).status, 200, "the phone stays paired to this Mac");
  assert.equal((await env.get(phone, "/api/v1/tasks")).status, 200, "local tasks still read");
});

test("row 3221 page: cycle host is a palette and keyboard command gated on more than one host", () => {
  const script = REMOTE_CONTROL_WEB_ASSETS["/app.js"]!.body;
  assert.match(script, /id: "cycle-host"/u, "the palette has a cycle-host command");
  assert.match(script, /state\.hosts\.length > 1/u, "it appears only when the session lists more than one host");
  assert.match(script, /cycleHost\(1\)/u, "cycling switches the target host");
  assert.match(script, /event\.key === "h"/u, "h cycles hosts from the keyboard");
  assert.match(script, /session\.hosts/u, "the page reads the session host list");
});
