// Run with: pnpm exec tsx --test tests/peer-environments-delegation.row3027.test.ts
// Row 3027: delegation over a real link: the task runs on the other machine as an ordinary thread, the
// journal survives a restart, the result is recorded for the parent, and a revoked link fails the task.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RemoteControlState } from "../packages/shared/src/index.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { DelegationService } from "../packages/desktop/src/main/peerEnvironments/delegationService.ts";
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
  const home = await mkdtemp(join(tmpdir(), "orvlet-delegate-"));
  const port = await freePort();
  let remoteStatus: "running" | "done" | "failed" = "running";
  const relay = new RemoteControlRelay({
    now: Date.now,
    windowOrder: () => [1],
    sendWindowState: () => {},
    sendAction: () => true,
    sendStart: (_window, start) => {
      queueMicrotask(() => relay.resolveStart(1, { startId: start.startId, outcome: "done", taskId: "remote-1", commandId: "cmd-1" }));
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
    now: Date.now,
    hostInfo: () => ({ name: "Host Mac", version: "test" }),
    uploadsPath: join(home, "uploads"),
    linksEnabled: () => true,
  });
  await host.initialize();
  await host.configure({ enabled: true, address: "127.0.0.1", port });
  await host.setStartProjects([LOCAL]);
  const publish = () => {
    relay.publishTasks(
      1,
      [{ taskId: "remote-1", title: "Delegated", project: "app", remote: false, status: remoteStatus, since: 1 }],
      { startTargets: [{ workspace: LOCAL.workspace, remote: false }], models: [] },
    );
    relay.publishDetail(1, {
      taskId: "remote-1",
      detail: {
        status: remoteStatus,
        canStop: false,
        canReply: false,
        olderItemsOmitted: false,
        pending: null,
        items: [
          { kind: "user", id: 1, text: "Do the thing", at: 1 },
          ...(remoteStatus === "done" ? [{ kind: "assistant" as const, id: 2, text: "All done: 3 files changed.", streaming: false, at: 2 }] : []),
        ],
      },
    });
  };
  publish();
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
  await client.act({ type: "setLinksEnabled", enabled: true });
  const started = await host.startPairing([], "limited");
  const state = await client.act({
    type: "add",
    address: `https://127.0.0.1:${port}/#fp=${started.fingerprint!.replace(/:/gu, "").toLowerCase()}`,
    code: started.pairing!.code,
    name: "Host Mac",
    linkAccess: "limited",
  });
  const environmentId = state.environments[0]!.id;
  const journal = join(home, "delegations.json");
  const makeService = () =>
    new DelegationService({
      path: journal,
      peers: {
        linkOf: (id) => {
          const env = client.getState().environments.find((entry) => entry.id === id);
          return env?.link ? { state: env.link.state } : null;
        },
        linksEnabled: () => client.getState().linksEnabled,
        call: (id, input) => client.callEnvironment(id, input),
      },
      now: Date.now,
      logger: { info: () => {}, warn: () => {} },
      pollMs: 50,
    });
  t.after(async () => {
    client.stop();
    await host.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return {
    host, client, environmentId, journal, makeService, publish,
    finishRemote: (status: "done" | "failed") => {
      remoteStatus = status;
      publish();
    },
  };
}

const until = async (check: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out: ${label}`);
};

test("delegation: runs on the other machine, survives a restart, and records the result for the parent", async (t) => {
  const env = await setUp(t);
  const first = env.makeService();
  await first.initialize();
  const record = await first.delegate({ parentTaskId: "parent-1", environmentId: env.environmentId, projectName: "app", prompt: "Do the thing" });
  await until(() => first.list()[0]?.state === "running", "the remote thread starts");
  assert.equal(first.list()[0]?.remoteTaskId, "remote-1");
  assert.equal(first.list()[0]?.projectId, env.host.getState().startProjects[0]!.id);
  assert.equal(env.host.getState().activity[0]?.action, "start", "it is an ordinary start on the host");
  // Restart: a new service reads the journal and carries on.
  first.stop();
  const persisted = JSON.parse(await readFile(env.journal, "utf8")) as { delegations: Array<{ id: string; state: string }> };
  assert.equal(persisted.delegations[0]?.state, "running");
  const second = env.makeService();
  await second.initialize();
  assert.equal(second.list()[0]?.id, record.id);
  env.finishRemote("done");
  await until(() => second.list()[0]?.state === "done", "the restarted service sees the result");
  assert.equal(second.list()[0]?.result, "All done: 3 files changed.");
  assert.equal(second.undelivered().length, 1, "the parent has not been told yet");
  await second.markDelivered(record.id);
  assert.equal(second.undelivered().length, 0);
  second.stop();
});

test("delegation: a revoked link fails the task with that reason; a named project that is not allowed fails too", async (t) => {
  const env = await setUp(t);
  const service = env.makeService();
  await service.initialize();
  // Control first: a good delegation starts.
  await service.delegate({ parentTaskId: "parent-1", environmentId: env.environmentId, projectName: "app", prompt: "Do the thing" });
  await until(() => service.list()[0]?.state === "running", "control: starts");
  // An unknown project is refused with a reason.
  await service.delegate({ parentTaskId: "parent-2", environmentId: env.environmentId, projectId: "nope", prompt: "x" });
  await until(() => service.list()[1]?.state === "failed", "unknown project fails");
  assert.match(service.list()[1]?.failure ?? "", /does not allow new tasks/u);
  // The host revokes the link; the running delegation fails with the reason.
  const deviceId = env.host.getState().devices.find((entry) => entry.link)!.id;
  await env.host.revokeDevice(deviceId);
  await until(() => service.list()[0]?.state === "failed", "revoked link fails the running task");
  assert.equal(service.list()[0]?.failure, "The link was revoked.");
  // A removed environment fails a new delegation.
  await env.client.act({ type: "remove", environmentId: env.environmentId });
  await service.delegate({ parentTaskId: "parent-3", environmentId: env.environmentId, projectName: "app", prompt: "x" });
  await until(() => service.list()[2]?.state === "failed", "removed environment fails");
  assert.match(service.list()[2]?.failure ?? "", /removed/u);
  service.stop();
});
