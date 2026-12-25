// Run with: pnpm exec tsx --test tests/peer-environments-groups.row3063.test.ts
// Row 3063: grouped checkouts. A project open on this Mac and on two real pinned-HTTPS hosts forms a group; its shared label
// may change only when this client holds orchestration:operate on EVERY member (the host with a read-only grant blocks it),
// the refusal is enforced in Main (not only the page), and a saved label survives a restart.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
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

async function startHost(home: string, name: string) {
  const port = await freePort();
  const relay = new RemoteControlRelay({ now: Date.now, windowOrder: () => [1], sendWindowState: () => {}, sendAction: () => true, sendStart: () => true, sentMessages: () => [] });
  const host = new RemoteControlController({
    store: new RemoteControlStore(join(home, `${name}.json`), fakeEncryption),
    relay,
    listInterfaces: () => [{ kind: "lan", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    hostInfo: () => ({ name, version: "test" }),
    uploadsPath: join(home, `${name}-uploads`),
    peer: { resources: () => ({ name, cpuLoad: 0.1, memoryUsed: 0.1 }), usage: async () => ({ status: "ready", tokens: 1, costUsd: 0 }) },
  });
  await host.initialize();
  await host.configure({ enabled: true, address: "127.0.0.1", port });
  relay.publishTasks(1, [], { startTargets: [{ workspace: "/Users/me/app", remote: false }], models: [] });
  await host.setStartProjects([{ workspace: "/Users/me/app", remote: false, name: "app" }]);
  return { host, port };
}

async function setUp(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-groups-"));
  const operate = await startHost(home, "Operate Mac");
  const readOnly = await startHost(home, "Read-only Mac");
  const build = () =>
    new PeerEnvironmentService({
      store: new PeerEnvironmentStore(join(home, "peer-environments.json"), fakeEncryption),
      logger: { info: () => {}, warn: () => {} },
      now: Date.now,
      machineName: () => "Mac mini",
      interfaces: () => ({}),
      onChanged: () => {},
      probeTimeoutMs: 1500,
      localProjectNames: async () => ["app"],
    });
  let client = build();
  await client.initialize();
  const pair = async (host: typeof operate, name: string, scopes: string[]) => {
    const started = await host.host.startPairing(scopes);
    const state = await client.act({ type: "add", address: `https://127.0.0.1:${host.port}/#fp=${started.fingerprint!.replace(/:/gu, "").toLowerCase()}`, code: started.pairing!.code, name });
    return state.environments.find((environment) => environment.name === name)!.id;
  };
  const operateId = await pair(operate, "Operate Mac", ["orchestration:read", "orchestration:operate"]);
  const readOnlyId = await pair(readOnly, "Read-only Mac", ["orchestration:read"]);
  t.after(async () => {
    client.stop();
    await operate.host.shutdown();
    await readOnly.host.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { get client() { return client; }, restart: async () => { client.stop(); client = build(); await client.initialize(); }, operateId, readOnlyId };
}

test("grouped checkouts: a read-only member blocks editing, Main refuses it, removing it allows it, the label survives a restart", async (t) => {
  const env = await setUp(t);
  const groups = async () => {
    const result = await env.client.query({ type: "projectGroups" });
    assert.ok(result.type === "projectGroups");
    return result.groups;
  };
  let [group] = await groups();
  assert.equal(group?.project, "app");
  assert.deepEqual(group!.members.map((member) => member.name).sort(), ["Operate Mac", "Read-only Mac", "This Mac"]);
  assert.equal(group!.members.find((member) => member.name === "Read-only Mac")!.canOperate, false);
  assert.equal(group!.members.find((member) => member.name === "Operate Mac")!.canOperate, true);
  assert.equal(group!.canEdit, false);
  assert.match(group!.reason ?? "", /missing on Read-only Mac/u);
  // Main enforces it: the action is refused although nothing in the page was involved.
  await assert.rejects(env.client.act({ type: "setGroupLabel", project: "app", label: "Shared" }), /missing on Read-only Mac/u);
  assert.equal(env.client.getState().groupLabels.app, undefined);
  // Control: with the read-only machine removed from the group, the same action succeeds.
  await env.client.act({ type: "remove", environmentId: env.readOnlyId });
  [group] = await groups();
  assert.equal(group!.canEdit, true);
  const saved = await env.client.act({ type: "setGroupLabel", project: "App", label: "Shared checkout" });
  assert.equal(saved.groupLabels.app, "Shared checkout");
  [group] = await groups();
  assert.equal(group!.label, "Shared checkout");
  await env.restart();
  [group] = await groups();
  assert.equal(group!.label, "Shared checkout", "the label survives a restart");
  // Clearing removes it.
  await env.client.act({ type: "setGroupLabel", project: "app", label: "" });
  [group] = await groups();
  assert.equal(group!.label, null);
});

test("a project open on only one machine is not a group", async (t) => {
  const env = await setUp(t);
  await env.client.act({ type: "remove", environmentId: env.operateId });
  await env.client.act({ type: "remove", environmentId: env.readOnlyId });
  const result = await env.client.query({ type: "projectGroups" });
  assert.ok(result.type === "projectGroups");
  assert.deepEqual(result.groups, []);
});
