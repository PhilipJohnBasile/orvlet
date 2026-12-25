// herdr integration (specs/herdr-integration.md): the socket client, discovery and the live
// connector against a fake herdr server that answers with herdr's own result shapes.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { herdrSocketCandidates } from "../packages/shared/src/herdr-protocol.ts";
import { checkHerdrSocket, listHerdrSocketCandidates } from "../packages/services/src/herd/adapters/herdrDiscovery.ts";
import { connectHerdrSocket, HerdrRequestError } from "../packages/services/src/herd/adapters/herdrSocketClient.ts";
import {
  createHerdrPaneActions,
  HerdrConnector,
  readHerdrSnapshot,
  type HerdrWatchState,
} from "../packages/services/src/herd/app/herdrConnector.ts";
import type { HerdrPorts } from "../packages/services/src/herd/app/ports.ts";
import { startFakeHerdr } from "./fixtures/fake-herdr-server.ts";

function ports(timers: Array<() => void> = []): HerdrPorts {
  return {
    listCandidates: async () => [],
    checkSocket: (path) => checkHerdrSocket(path),
    connect: (path) => connectHerdrSocket(path),
    setTimeout: (callback) => {
      timers.push(callback);
      return { cancel: () => undefined };
    },
  };
}

async function until<T>(read: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("socket resolution follows herdr's order and the XDG config folder", () => {
  const env = { XDG_CONFIG_HOME: "/cfg", HERDR_SOCKET_PATH: "/run/h.sock", HERDR_SESSION: "work" };
  assert.deepEqual(herdrSocketCandidates({ env, home: "/home/u" }), [
    "/run/h.sock",
    "/cfg/herdr/sessions/work/herdr.sock",
    "/cfg/herdr/herdr.sock",
  ]);
  assert.deepEqual(herdrSocketCandidates({ env: { HERDR_SESSION: "../evil" }, home: "/home/u" }), ["/home/u/.config/herdr/herdr.sock"]);
});

test("discovery accepts only the user's own sockets and lists named sessions", async (t) => {
  const fake = await startFakeHerdr();
  t.after(() => fake.close());
  const root = await mkdtemp(join(tmpdir(), "orvlet-herdr-discovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await checkHerdrSocket(fake.socketPath), { ok: true });
  assert.deepEqual(await checkHerdrSocket(join(root, "absent.sock")), { ok: false, reason: "missing" });
  await writeFile(join(root, "file.sock"), "");
  assert.deepEqual(await checkHerdrSocket(join(root, "file.sock")), { ok: false, reason: "not-a-socket" });
  await symlink(fake.socketPath, join(root, "link.sock"));
  assert.deepEqual(await checkHerdrSocket(join(root, "link.sock")), { ok: false, reason: "symlink" });
  assert.deepEqual(await checkHerdrSocket(fake.socketPath, 4242424), { ok: false, reason: "foreign-owner" });
  await mkdir(join(root, "herdr", "sessions", "side"), { recursive: true });
  const candidates = await listHerdrSocketCandidates({ env: { XDG_CONFIG_HOME: root }, home: "/nowhere" });
  assert.deepEqual(candidates.map((entry) => entry.session), ["default", "side"]);
});

test("the client validates herdr's result shapes, keeps unknown fields and reports errors", async (t) => {
  const fake = await startFakeHerdr();
  t.after(() => fake.close());
  const connection = await connectHerdrSocket(fake.socketPath);
  t.after(() => connection.close());
  assert.equal((await connection.request("ping")).type, "pong");
  const views = await readHerdrSnapshot(connection, { session: "default", socketPath: fake.socketPath });
  assert.deepEqual(
    views.map((view) => [view.paneId, view.agent, view.status, view.workspaceLabel, view.tabLabel]),
    [
      ["w1:p1", "Claude Code", "working", "api", "agents"],
      ["w1:p2", null, "unknown", "api", "agents"],
    ],
  );
  await assert.rejects(connection.request("pane.read", { pane_id: "w9:p9", source: "recent" }), (error: unknown) =>
    error instanceof HerdrRequestError && error.code === "not_found",
  );
});

test("pane actions bound reads and waits, sanitize text and address agents by target", async (t) => {
  const fake = await startFakeHerdr();
  t.after(() => fake.close());
  const actions = createHerdrPaneActions(ports());
  assert.equal(await actions.readPane(fake.socketPath, "w1:p1", 10_000), "line one\nline two");
  await actions.sendText(fake.socketPath, "w1:p1", "ls\u001b[31m -la\n");
  await actions.promptAgent(fake.socketPath, "w1:p1", "review the diff");
  await actions.waitAgent(fake.socketPath, "w1:p1", 99 * 60_000);
  const byMethod = Object.fromEntries(fake.requests.map((request) => [request.method, request.params]));
  assert.equal(byMethod["pane.read"]?.lines, 500);
  assert.equal(byMethod["pane.send_text"]?.text, "ls[31m -la\n");
  assert.deepEqual(byMethod["agent.prompt"], { target: "w1:p1", text: "review the diff" });
  assert.equal(byMethod["agent.wait"]?.timeout_ms, 10 * 60_000);
});

test("the connector follows status live and resnapshots after events_lost", async (t) => {
  const fake = await startFakeHerdr();
  t.after(() => fake.close());
  const timers: Array<() => void> = [];
  const connector = new HerdrConnector(ports(timers), { session: "default", socketPath: fake.socketPath });
  const states: HerdrWatchState[] = [];
  const dispose = connector.watch((state) => states.push(state));
  t.after(dispose);
  await until(() => (states.at(-1)?.status === "live" ? true : undefined));
  const subscribe = fake.requests.find((request) => request.method === "events.subscribe");
  assert.ok(
    (subscribe!.params.subscriptions as Array<Record<string, unknown>>).some(
      (entry) => entry.type === "pane.agent_status_changed" && entry.pane_id === "w1:p1",
    ),
  );

  fake.push("pane.agent_status_changed", { pane_id: "w1:p1", agent_status: "blocked" });
  await until(() => {
    const last = states.at(-1);
    return last?.status === "live" && last.panes[0]?.status === "blocked" ? true : undefined;
  });

  const snapshotsBefore = fake.requests.filter((request) => request.method === "pane.list").length;
  fake.state.agents[0]!.agent_status = "done";
  fake.loseEvents();
  await until(() => (states.at(-1)?.status === "disconnected" ? true : undefined));
  assert.equal(timers.length, 1, "one bounded retry is scheduled");
  timers.shift()!();
  await until(() => {
    const last = states.at(-1);
    return last?.status === "live" && last.panes[0]?.status === "done" ? true : undefined;
  });
  assert.ok(fake.requests.filter((request) => request.method === "pane.list").length > snapshotsBefore);
});

test("backoff stops after three attempts until the user reconnects", async () => {
  const timers: Array<() => void> = [];
  const connector = new HerdrConnector(ports(timers), { session: "default", socketPath: "/nonexistent/herdr.sock" });
  const states: HerdrWatchState[] = [];
  const dispose = connector.watch((state) => states.push(state));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await until(() => (timers.length > 0 ? true : undefined));
    timers.shift()!();
  }
  await until(() => (states.filter((state) => state.status === "disconnected").length === 4 ? true : undefined));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(timers.length, 0, "no retry after the third");
  connector.reconnect();
  await until(() => (timers.length === 1 ? true : undefined));
  dispose();
});

test("the herd service stays off by default and connects only to discovered sockets", async (t) => {
  const { createHerdService } = await import("../packages/services/src/herd/adapters/createHerdService.ts");
  const fake = await startFakeHerdr();
  t.after(() => fake.close());
  let integration = false;
  const service = createHerdService({
    readSettings: async () => ({ herdrIntegration: integration }),
    env: { HERDR_SOCKET_PATH: fake.socketPath, XDG_CONFIG_HOME: fake.folder },
    home: "/nowhere",
  });
  t.after(() => service.disposeAll());
  assert.deepEqual(await service.listHerdrSessions(), []);
  await assert.rejects(service.watchHerdrSession({ socketPath: fake.socketPath }), /integration is off/u);
  assert.equal(fake.requests.length, 0, "nothing connects while the setting is off");

  integration = true;
  const sessions = await service.listHerdrSessions();
  assert.deepEqual(sessions[0], { session: "HERDR_SOCKET_PATH", socketPath: fake.socketPath, available: true });
  await assert.rejects(service.readHerdrPane({ socketPath: "/tmp/other.sock", paneId: "w1:p1" }), /not found/u);

  const changes: string[] = [];
  service.onDidChangeHerdrSession((change) => changes.push(change.state.status));
  await service.watchHerdrSession({ socketPath: fake.socketPath });
  await until(() => (changes.includes("live") ? true : undefined));
  assert.equal(await service.readHerdrPane({ socketPath: fake.socketPath, paneId: "w1:p1", lines: 5 }), "line one\nline two");
  service.disposeAll();
  await until(() => (fake.subscriptionCount() === 0 ? true : undefined));
});

test("turning the integration off ends live watches and refuses actions; long text is refused", async (t) => {
  const { createHerdService } = await import("../packages/services/src/herd/adapters/createHerdService.ts");
  const fake = await startFakeHerdr();
  t.after(() => fake.close());
  let integration = true;
  const service = createHerdService({
    readSettings: async () => ({ herdrIntegration: integration }),
    env: { HERDR_SOCKET_PATH: fake.socketPath, XDG_CONFIG_HOME: fake.folder },
    home: "/nowhere",
  });
  t.after(() => service.disposeAll());
  const states: string[] = [];
  service.onDidChangeHerdrSession((change) => states.push(change.state.status));
  await service.watchHerdrSession({ socketPath: fake.socketPath });
  await until(() => (states.includes("live") && fake.subscriptionCount() === 1 ? true : undefined));
  await assert.rejects(
    service.sendHerdrPaneText({ socketPath: fake.socketPath, paneId: "w1:p1", text: "x".repeat(2_001) }),
    /longer than 2000/u,
  );
  integration = false;
  await service.settingsChanged();
  assert.equal(states.at(-1), "off");
  await until(() => (fake.subscriptionCount() === 0 ? true : undefined));
  await assert.rejects(service.readHerdrPane({ socketPath: fake.socketPath, paneId: "w1:p1" }), /integration is off/u);
});

test("a socket reached through a symlinked folder is refused", async (t) => {
  const fake = await startFakeHerdr();
  t.after(() => fake.close());
  const root = await mkdtemp(join(tmpdir(), "orvlet-herdr-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(fake.folder, join(root, "linked"));
  assert.deepEqual(await checkHerdrSocket(join(root, "linked", "herdr.sock")), { ok: false, reason: "symlink" });
});
