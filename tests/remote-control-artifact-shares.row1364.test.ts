// Run with: pnpm exec tsx --test tests/remote-control-artifact-shares.row1364.test.ts
// specs/remote-control-shared-artifacts-row1364.md: share grants in Main's sealed store, per-device
// listing and reads relayed only to a window that has the project open, refusals before anything is
// relayed (unshared, another device's, a same-path project under another identity), view-only and
// stale suggestions, the owner's Apply moving the shared version, revocation and restart.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { checkServerIdentity } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RemoteControlArtifactRequest } from "../packages/shared/src/index.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { upsertArtifactShare, withoutDevice } from "../packages/desktop/src/main/remoteControl/remoteControlArtifactShares.ts";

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

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

function call(options: { port: number; ca: string; method?: string; path: string; token?: string; body?: unknown }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        ca: options.ca,
        checkServerIdentity: (_host, certificate) => checkServerIdentity("127.0.0.1", certificate),
        headers: {
          host: `127.0.0.1:${options.port}`,
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(payload ? { "content-type": "application/json" } : {}),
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

const PROJECT = "/Users/me/notes";
const REMOTE = "remote:ssh:box:22:me:/Users/me/notes";
const V1 = "1".repeat(64);
const V2 = "2".repeat(64);
const V3 = "3".repeat(64);
const ARTIFACT = "a".repeat(24);
const OTHER_ARTIFACT = "b".repeat(24);

interface Host {
  controller: RemoteControlController;
  relay: RemoteControlRelay;
  requests: Array<{ windowId: number; request: RemoteControlArtifactRequest }>;
  /** The window's answer to each relayed request. */
  answer: (windowId: number, request: RemoteControlArtifactRequest) => void;
}

async function startHost(t: TestContext, filePath: string): Promise<Host> {
  const host = { requests: [], answer: () => {} } as unknown as Host;
  host.relay = new RemoteControlRelay({
    now: Date.now,
    windowOrder: () => [1, 2],
    sendWindowState: () => {},
    sendAction: () => true,
    sendStart: () => true,
    sendArtifactRequest: (windowId, request) => {
      host.requests.push({ windowId, request });
      queueMicrotask(() => host.answer(windowId, request));
      return true;
    },
    sentMessages: () => host.controller.sentMessages(),
  });
  host.controller = new RemoteControlController({
    store: new RemoteControlStore(filePath, fakeEncryption),
    relay: host.relay,
    listInterfaces: () => [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
  });
  await host.controller.initialize();
  t.after(() => host.controller.shutdown());
  return host;
}

async function pair(host: Host, port: number, ca: string, deviceName: string) {
  const state = await host.controller.startPairing();
  const paired = await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: state.pairing!.code, deviceName } });
  assert.equal(paired.status, 200);
  return { token: String(paired.body.token), id: (paired.body.device as { id: string }).id };
}

const share = (deviceIds: string[], overrides: Record<string, unknown> = {}) => ({
  workspace: PROJECT,
  remote: false,
  taskId: "task-1",
  artifactId: ARTIFACT,
  versionHash: V1,
  title: "Release notes",
  projectName: "notes",
  kind: "markdown",
  access: "suggest",
  deviceIds,
  ...overrides,
});

async function setUp(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1364-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const filePath = join(home, "remote-control.json");
  const port = await freePort();
  const host = await startHost(t, filePath);
  await host.controller.configure({ enabled: true, address: "127.0.0.1", port });
  const ca = (JSON.parse(await readFile(filePath, "utf8")) as { certificatePem: string }).certificatePem;
  const phone = await pair(host, port, ca, "Phone");
  const tablet = await pair(host, port, ca, "Tablet");
  return { home, filePath, port, ca, host, phone, tablet };
}

test("share grants: validation, a sealed store, older files read as none, devices removed from shares", async (t) => {
  const devices = ["d1", "d2"];
  assert.throws(() => upsertArtifactShare([], share(["d9"]), devices, 1), /paired devices/u);
  assert.throws(() => upsertArtifactShare([], share(devices, { kind: "html" }), devices, 1), /cannot be shared/u, "HTML is view only");
  assert.throws(() => upsertArtifactShare([], share(devices, { workspace: REMOTE, remote: false }), devices, 1), /cannot be shared/u, "a local share cannot carry a remote identity");
  assert.throws(() => upsertArtifactShare([], share(devices, { workspace: PROJECT, remote: true }), devices, 1), /cannot be shared/u, "a remote share needs its remote identity");
  const first = upsertArtifactShare([], share(["d1"]), devices, 1, () => "s1");
  const updated = upsertArtifactShare(first.shares, share(devices, { versionHash: V2, access: "view" }), devices, 2, () => "s2");
  assert.equal(updated.shares.length, 1, "the same artifact is one share");
  assert.equal(updated.share.id, "s1");
  assert.equal(updated.share.sharedAt, 1);
  assert.equal(updated.share.versionHash, V2);
  assert.deepEqual(withoutDevice(updated.shares, "d1")[0]!.deviceIds, ["d2"]);
  assert.deepEqual(withoutDevice(withoutDevice(updated.shares, "d1"), "d2"), [], "a share without devices ends");

  const env = await setUp(t);
  const state = await env.host.controller.setArtifactShare(share([env.phone.id]));
  assert.equal(state.artifactShares?.length, 1);
  const file = await readFile(env.filePath, "utf8");
  assert.equal(file.includes("Release notes"), false, "the share is inside the sealed part");
  const sealed = JSON.parse(Buffer.from((JSON.parse(file) as { sealed: string }).sealed.slice("sealed:".length), "base64").toString()) as { artifactShares: unknown[] };
  assert.equal(sealed.artifactShares.length, 1);
  // A file written before shares existed reads as none.
  const legacy = JSON.parse(file) as { sealed: string };
  const legacySealed = JSON.parse(Buffer.from(legacy.sealed.slice("sealed:".length), "base64").toString()) as Record<string, unknown>;
  delete legacySealed.artifactShares;
  const legacyPath = join(env.home, "legacy.json");
  await writeFile(legacyPath, JSON.stringify({ ...legacy, sealed: `sealed:${Buffer.from(JSON.stringify(legacySealed)).toString("base64")}` }));
  const loaded = await new RemoteControlStore(legacyPath, fakeEncryption).load();
  assert.equal(loaded.kind, "loaded");
  assert.deepEqual(loaded.kind === "loaded" ? loaded.data.sealed.artifactShares : null, []);
});

test("devices see only their shares; reads go only to a window with the project open, with exactly the shared version", async (t) => {
  const { host, port, ca, phone, tablet } = await setUp(t);
  const state = await host.controller.setArtifactShare(share([phone.id]));
  const id = state.artifactShares![0]!.id;
  await host.controller.setArtifactShare(share([tablet.id], { artifactId: OTHER_ARTIFACT, title: "Private plan", access: "view" }));

  const listed = await call({ port, ca, path: "/api/v1/artifacts", token: phone.token });
  assert.deepEqual((listed.body.artifacts as Array<{ title: string }>).map((entry) => entry.title), ["Release notes"], "the phone sees only its share");
  assert.equal((await call({ port, ca, path: "/api/v1/artifacts", token: tablet.token })).body.artifacts instanceof Array, true);

  // No window has the project open yet.
  const closed = await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: phone.token });
  assert.equal(closed.status, 404);
  assert.equal(closed.body.error, "This artifact is not open on your Mac.");
  assert.equal(host.requests.length, 0);

  // Window 2 has a project with the same path but a remote identity; window 1 has the local project.
  host.relay.publishTasks(2, [], { startTargets: [], models: [], openWorkspaces: [{ workspace: REMOTE, remote: true }] });
  host.relay.publishTasks(1, [], { startTargets: [], models: [], openWorkspaces: [{ workspace: PROJECT, remote: false }] });
  host.answer = (windowId, request) =>
    host.relay.resolveArtifact(windowId, { requestId: request.requestId, outcome: "done", text: "# Release notes\n\nv1\n" });
  const read = await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: phone.token });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.text, "# Release notes\n\nv1\n");
  assert.equal(read.body.version, V1);
  assert.deepEqual(Object.keys(read.body).sort(), ["access", "id", "kind", "sharedAt", "suggestions", "text", "title", "version"], "no path, task or project detail");
  assert.equal(host.requests.length, 1);
  assert.equal(host.requests[0]!.windowId, 1, "the window with the local project, not the same-path remote one");
  assert.deepEqual(host.requests[0]!.request.scope, { workspace: PROJECT, remote: false, taskId: "task-1", artifactId: ARTIFACT, versionHash: V1 });

  // Another device's share and unknown ids look the same, and nothing is relayed for them.
  const foreignId = (await call({ port, ca, path: "/api/v1/artifacts", token: tablet.token })).body.artifacts as Array<{ id: string }>;
  const foreign = await call({ port, ca, path: `/api/v1/artifacts/${foreignId[0]!.id}`, token: phone.token });
  assert.deepEqual([foreign.status, foreign.body.error], [404, "Not shared."]);
  const unknown = await call({ port, ca, path: "/api/v1/artifacts/00000000-0000-4000-8000-000000000000", token: phone.token });
  assert.deepEqual([unknown.status, unknown.body.error], [404, "Not shared."]);
  assert.equal(host.requests.length, 1, "nothing was relayed for refused reads");
  assert.equal((await call({ port, ca, path: `/api/v1/artifacts/${id}` })).status, 401, "a token is required");
});

test("suggestions: view-only and stale bases are refused; the owner's Apply moves the shared version, Discard does not", async (t) => {
  const { host, port, ca, phone, tablet } = await setUp(t);
  const id = (await host.controller.setArtifactShare(share([phone.id, tablet.id])).then((state) => state.artifactShares![0]!)).id;
  host.relay.publishTasks(1, [], { startTargets: [], models: [], openWorkspaces: [{ workspace: PROJECT, remote: false }] });
  const reviews: RemoteControlArtifactRequest[] = [];
  host.answer = (windowId, request) => {
    if (request.kind === "read") host.relay.resolveArtifact(windowId, { requestId: request.requestId, outcome: "done", text: "text" });
    else reviews.push(request);
  };

  const stale = await call({ port, ca, method: "POST", path: `/api/v1/artifacts/${id}/suggestions`, token: phone.token, body: { baseVersion: V2, text: "x" } });
  assert.equal(stale.status, 409);
  const sent = await call({ port, ca, method: "POST", path: `/api/v1/artifacts/${id}/suggestions`, token: phone.token, body: { baseVersion: V1, text: "# Release notes\n\nv2 from the phone\n" } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.outcome, "pending");
  while (reviews.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(reviews[0]!.kind, "suggest");
  assert.equal(reviews[0]!.kind === "suggest" ? reviews[0]!.device.name : "", "Phone");
  let read = await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: phone.token });
  assert.deepEqual((read.body.suggestions as Array<{ status: string }>).map((item) => item.status), ["pending"], "nothing is applied before the owner answers");
  assert.equal(read.body.version, V1);
  // The tablet does not see the phone's suggestion.
  assert.deepEqual((await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: tablet.token })).body.suggestions, []);

  host.relay.resolveArtifact(1, { requestId: reviews[0]!.requestId, outcome: "applied", versionHash: V3 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  read = await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: phone.token });
  assert.equal(read.body.version, V3, "the share now names the version the owner's Apply created");
  assert.deepEqual((read.body.suggestions as Array<{ status: string }>).map((item) => item.status), ["applied"]);
  assert.equal(host.controller.getState().activity.find((entry) => entry.action === "suggest")?.outcome, "done");

  const second = await call({ port, ca, method: "POST", path: `/api/v1/artifacts/${id}/suggestions`, token: tablet.token, body: { baseVersion: V3, text: "nope" } });
  assert.equal(second.status, 200);
  while (reviews.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  host.relay.resolveArtifact(1, { requestId: reviews[1]!.requestId, outcome: "discarded" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  read = await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: tablet.token });
  assert.equal(read.body.version, V3, "a discarded suggestion changes nothing");
  assert.deepEqual((read.body.suggestions as Array<{ status: string }>).map((item) => item.status), ["discarded"]);

  // A view-only share takes no suggestion.
  await host.controller.setArtifactShare(share([phone.id], { access: "view", versionHash: V3 }));
  const viewOnly = await call({ port, ca, method: "POST", path: `/api/v1/artifacts/${id}/suggestions`, token: phone.token, body: { baseVersion: V3, text: "x" } });
  assert.equal(viewOnly.status, 403);
  assert.equal((await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: tablet.token })).status, 404, "the update removed the tablet");
});

test("revocation closes access at once; a restart keeps the grants and drops pending suggestions", async (t) => {
  const { host, port, ca, phone, tablet, filePath } = await setUp(t);
  const id = (await host.controller.setArtifactShare(share([phone.id, tablet.id]))).artifactShares![0]!.id;
  host.relay.publishTasks(1, [], { startTargets: [], models: [], openWorkspaces: [{ workspace: PROJECT, remote: false }] });
  host.answer = (windowId, request) => {
    if (request.kind === "read") host.relay.resolveArtifact(windowId, { requestId: request.requestId, outcome: "done", text: "text" });
  };
  assert.equal((await call({ port, ca, method: "POST", path: `/api/v1/artifacts/${id}/suggestions`, token: phone.token, body: { baseVersion: V1, text: "pending" } })).status, 200);

  // Revoking the tablet removes it from the share; the phone keeps access.
  await host.controller.revokeDevice(tablet.id);
  assert.equal((await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: tablet.token })).status, 401);
  assert.deepEqual(host.controller.getState().artifactShares![0]!.deviceIds, [phone.id]);

  // Restart: the same file, a new owner.
  await host.controller.shutdown();
  const second = await startHost(t, filePath);
  const restored = second.controller.getState();
  assert.equal(restored.artifactShares?.length, 1, "the grant survives");
  assert.equal(second.requests.length, 0, "nothing is relayed at startup");
  const before = await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: phone.token });
  assert.equal(before.status, 404, "no window reported the project yet");
  second.relay.publishTasks(1, [], { startTargets: [], models: [], openWorkspaces: [{ workspace: PROJECT, remote: false }] });
  second.answer = (windowId, request) => second.relay.resolveArtifact(windowId, { requestId: request.requestId, outcome: "done", text: "text" });
  const after = await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: phone.token });
  assert.equal(after.status, 200);
  assert.deepEqual(after.body.suggestions, [], "the pending suggestion was not kept or replayed");
  assert.equal(second.requests.filter((entry) => entry.request.kind === "suggest").length, 0);

  // Stop sharing closes access; nothing else changes.
  await second.controller.revokeArtifactShare(id);
  assert.deepEqual([(await call({ port, ca, path: `/api/v1/artifacts/${id}`, token: phone.token })).status], [404]);
  assert.deepEqual((await call({ port, ca, path: "/api/v1/artifacts", token: phone.token })).body.artifacts, []);
  assert.equal(second.controller.getState().devices.length, 1, "the device stays paired");
});
