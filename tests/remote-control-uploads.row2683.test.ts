// Run with: pnpm exec tsx --test tests/remote-control-uploads.row2683.test.ts
// Row 2683: a paired device uploads a file in chunks, learns the committed offset after a dropped
// connection, resumes at that offset, and attaches the completed file to a reply.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RemoteControlAction, RemoteControlState } from "../packages/shared/src/index.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import {
  MAX_REMOTE_UPLOAD_BYTES,
  RemoteControlUploads,
} from "../packages/desktop/src/main/remoteControl/remoteControlUploads.ts";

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

function call(options: {
  port: number;
  ca: string;
  method?: string;
  path: string;
  token?: string;
  body?: unknown;
  raw?: Uint8Array;
  offset?: number;
}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? options.raw : Buffer.from(JSON.stringify(options.body));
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
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
          ...(options.raw !== undefined ? { "content-type": "application/octet-stream" } : {}),
          ...(options.offset !== undefined ? { "upload-offset": String(options.offset) } : {}),
          ...(payload ? { "content-length": String(Buffer.byteLength(payload)) } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(text) as Record<string, unknown>;
          } catch {
            body = { text };
          }
          resolve({ status: response.statusCode ?? 0, body });
        });
      },
    );
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

async function setUp(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-remote-upload-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const port = await freePort();
  const sentActions: RemoteControlAction[] = [];
  let answer: (action: RemoteControlAction) => void = () => {};
  let controller: RemoteControlController;
  const relay = new RemoteControlRelay({
    now: Date.now,
    windowOrder: () => [1],
    sendWindowState: () => {},
    sendAction: (_windowId, action) => {
      sentActions.push(action);
      queueMicrotask(() => answer(action));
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
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    uploadsPath: join(home, "remote-control-uploads"),
  });
  await controller.initialize();
  t.after(() => controller.shutdown());
  const state = await controller.configure({ enabled: true, address: "127.0.0.1", port });
  assert.equal(state.running, true);
  const stored = JSON.parse(await readFile(join(home, "remote-control.json"), "utf8")) as { certificatePem: string };
  const pairing = await controller.startPairing();
  assert.ok(pairing.pairing);
  const paired = await call({
    port,
    ca: stored.certificatePem,
    method: "POST",
    path: "/api/v1/pair",
    body: { code: pairing.pairing.code, deviceName: "Fixture phone" },
  });
  assert.equal(paired.status, 200);
  relay.publishTasks(1, [
    { taskId: "task-1", title: "A running task", project: "orvlet", remote: false, status: "running", since: 1 },
  ]);
  return {
    controller,
    relay,
    port,
    ca: stored.certificatePem,
    token: String(paired.body.token),
    sentActions,
    setAnswer: (next: (action: RemoteControlAction) => void) => {
      answer = next;
    },
  };
}

test("a completed question attachment belongs to one task and interaction, even across retries and restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-upload-question-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uploads = new RemoteControlUploads(root);
  const device = "device-1";
  const file = await uploads.begin(device, { fileName: "answer.txt", mime: "text/plain", size: 1 });
  assert.ok(file);
  const ids = [file.uploadId];
  await uploads.append(device, file.uploadId, 0, new Uint8Array([1]));
  const first = { taskId: "task", interactionId: "question-1" };
  const next = { taskId: "task", interactionId: "question-2" };
  assert.equal(await uploads.resolveCompleted(device, [...ids, "missing"], next), null);
  const [a, b] = await Promise.all([
    uploads.resolveCompleted(device, ids, first),
    uploads.resolveCompleted(device, ids, next),
  ]);
  assert.equal(a?.length, 1);
  assert.equal(b, null);
  const reopened = new RemoteControlUploads(root);
  assert.deepEqual(await reopened.resolveCompleted(device, ids, first), a);
  assert.equal(await reopened.resolveCompleted(device, ids, { ...first, taskId: "other" }), null);
  assert.equal(await reopened.resolveCompleted(device, ids), null);
  assert.equal(await reopened.resolveCompleted("device-2", ids, first), null);
  assert.deepEqual(Object.keys((await reopened.status(device, file.uploadId))!).sort(),
    ["complete", "fileName", "mime", "offset", "size", "uploadId"]);

  const ordinary = await uploads.begin(device, { fileName: "ordinary.txt", mime: "text/plain", size: 1 });
  assert.ok(ordinary);
  const id = ordinary.uploadId;
  await uploads.append(device, id, 0, new Uint8Array([2]));
  assert.equal((await uploads.resolveCompleted(device, [id, id]))?.length, 1);
  assert.equal(await reopened.resolveCompleted(device, [id], first), null);
  assert.equal((await reopened.resolveCompleted(device, [id]))?.length, 1);

  const raced = await uploads.begin(device, { fileName: "race.txt", mime: "text/plain", size: 1 });
  assert.ok(raced);
  await uploads.append(device, raced.uploadId, 0, new Uint8Array([3]));
  const [resolved, removed] = await Promise.all([
    uploads.resolveCompleted(device, [raced.uploadId, raced.uploadId], first),
    uploads.abort(device, raced.uploadId),
  ]);
  assert.equal(resolved?.length, 1);
  assert.equal(removed, true);
  assert.equal(await uploads.status(device, raced.uploadId), null);
});

test("answer grant revision binding persists across restart without blocking plain reply uploads", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-upload-grant-version-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uploads = new RemoteControlUploads(root);
  const device = "device-1";

  assert.equal(await uploads.readAnswerGrantVersion(device), 0);
  await uploads.saveAnswerGrantVersion(device, 3);
  assert.equal(await uploads.readAnswerGrantVersion(device), 3);
  await uploads.saveAnswerGrantVersion(device, 1);
  assert.equal(await uploads.readAnswerGrantVersion(device), 3, "persisted revision stays monotonic");

  const granted = await uploads.begin(device, { fileName: "answer.txt", mime: "text/plain", size: 2 }, { answerGrantVersion: 3 });
  assert.ok(granted);
  assert.ok((await uploads.append(device, granted.uploadId, 0, new Uint8Array([4, 5]))).ok);
  assert.deepEqual(
    Object.keys((await uploads.status(device, granted.uploadId))!).sort(),
    ["complete", "fileName", "mime", "offset", "size", "uploadId"],
  );

  // Stale or absent grant revisions are refused before claiming.
  assert.equal(await uploads.resolveCompleted(device, [granted.uploadId], { taskId: "task", interactionId: "q1", grantVersion: 5 }), null);
  assert.equal(await uploads.resolveCompleted(device, [granted.uploadId], { taskId: "task", interactionId: "q1" }), null);

  // Matching grant revision succeeds and survives restart for retries on the same task, interaction and revision.
  const claim = { taskId: "task", interactionId: "q1", grantVersion: 3 };
  const resolved = await uploads.resolveCompleted(device, [granted.uploadId], claim);
  assert.equal(resolved?.length, 1);

  const reopened = new RemoteControlUploads(root);
  assert.equal(await reopened.readAnswerGrantVersion(device), 3);
  assert.deepEqual(await reopened.resolveCompleted(device, [granted.uploadId], claim), resolved);
  assert.equal(await reopened.resolveCompleted(device, [granted.uploadId], { ...claim, grantVersion: 5 }), null);
  assert.equal(await reopened.resolveCompleted(device, [granted.uploadId], { ...claim, interactionId: "q2" }), null);
  assert.equal(await reopened.resolveCompleted(device, [granted.uploadId]), null, "claimed answer upload cannot become a reply");

  // An upload started without an answer grant cannot become an answer, but works as a plain reply.
  const ungranted = await uploads.begin(device, { fileName: "reply.txt", mime: "text/plain", size: 1 });
  assert.ok(ungranted);
  assert.ok((await uploads.append(device, ungranted.uploadId, 0, new Uint8Array([9]))).ok);
  assert.equal(await reopened.resolveCompleted(device, [ungranted.uploadId], claim), null);
  assert.equal((await reopened.resolveCompleted(device, [ungranted.uploadId]))?.length, 1);

  // An unclaimed upload from an earlier grant revision still works for a plain reply.
  const priorGrant = await uploads.begin(device, { fileName: "reply2.txt", mime: "text/plain", size: 1 }, { answerGrantVersion: 1 });
  assert.ok(priorGrant);
  assert.ok((await uploads.append(device, priorGrant.uploadId, 0, new Uint8Array([8]))).ok);
  assert.equal(await reopened.resolveCompleted(device, [priorGrant.uploadId], claim), null);
  assert.equal((await reopened.resolveCompleted(device, [priorGrant.uploadId]))?.length, 1);

  // Stale cleanup preserves the persisted grant revision; revoking the device clears it.
  assert.equal(await reopened.removeStale(device), 0);
  assert.equal(await reopened.readAnswerGrantVersion(device), 3);
  await reopened.removeDevice(device);
  assert.equal(await reopened.readAnswerGrantVersion(device), 0);
});
test("expiry skips another device and an attachment just claimed by a question", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-upload-expiry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = 1;
  const uploads = new RemoteControlUploads(root, () => now);
  const stage = async (id: string) => {
    const file = await uploads.begin(id, { fileName: "note.txt", mime: "text/plain", size: 1 });
    assert.ok(file);
    assert.ok((await uploads.append(id, file.uploadId, 0, new Uint8Array([1]))).ok);
    return file.uploadId;
  };
  const stale = await stage("alpha");
  const recent = await stage("alpha");
  const other = await stage("beta");
  const hour = 60 * 60 * 1000;
  now += 23 * hour;
  assert.equal((await uploads.resolveCompleted("alpha", [recent], { taskId: "t", interactionId: "i" }))?.length, 1);
  now += 2 * hour;
  assert.equal(await uploads.removeStale("alpha"), 1);
  assert.equal(await uploads.status("alpha", stale), null);
  assert.ok(await uploads.status("alpha", recent));
  assert.ok(await uploads.status("beta", other));
  assert.equal(await uploads.removeStale(), 1);
  assert.equal(await uploads.status("beta", other), null);
});


test("upload store: chunks at explicit offsets, resume, abort and the 1 GiB limit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-upload-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uploads = new RemoteControlUploads(root);
  const begin = await uploads.begin("device-1", { fileName: "../../report.pdf", mime: "application/pdf", size: 10 });
  assert.ok(begin);
  assert.equal(begin.fileName, "report.pdf");
  assert.equal(begin.offset, 0);
  assert.deepEqual(await uploads.append("device-1", begin.uploadId, 0, new Uint8Array([1, 2, 3, 4])), {
    ok: true,
    offset: 4,
    complete: false,
  });
  // A dropped connection: the committed offset is four bytes, not lost.
  assert.equal((await uploads.status("device-1", begin.uploadId))?.offset, 4);
  // A retry at the old offset is refused with the committed one.
  assert.deepEqual(await uploads.append("device-1", begin.uploadId, 0, new Uint8Array([9])), {
    ok: false,
    reason: "offset",
    offset: 4,
  });
  assert.deepEqual(await uploads.append("device-1", begin.uploadId, 4, new Uint8Array([5, 6, 7, 8, 9, 10])), {
    ok: true,
    offset: 10,
    complete: true,
  });
  const files = await uploads.resolveCompleted("device-1", [begin.uploadId]);
  assert.equal(files?.length, 1);
  assert.deepEqual([...await readFile(files![0]!.path)], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(await uploads.resolveCompleted("device-2", [begin.uploadId]), null, "another device cannot use it");
  assert.equal(await uploads.begin("device-1", { fileName: "x.bin", mime: "application/octet-stream", size: MAX_REMOTE_UPLOAD_BYTES + 1 }), null);
  assert.equal(await uploads.abort("device-1", begin.uploadId), true);
  assert.equal(await uploads.status("device-1", begin.uploadId), null);
});

test("listener: upload, resume at the saved offset, and attach the file to a reply", async (t) => {
  const env = await setUp(t);
  const begin = await call({
    port: env.port,
    ca: env.ca,
    method: "POST",
    path: "/api/v1/uploads",
    token: env.token,
    body: { fileName: "photo.jpg", mime: "image/jpeg", size: 9 },
  });
  assert.equal(begin.status, 201);
  const uploadId = String(begin.body.uploadId);
  assert.match(uploadId, /^[0-9a-f-]{36}$/u);
  const first = await call({
    port: env.port,
    ca: env.ca,
    method: "PATCH",
    path: `/api/v1/uploads/${uploadId}`,
    token: env.token,
    offset: 0,
    raw: new Uint8Array([1, 2, 3, 4]),
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.offset, 4);
  assert.equal(first.body.complete, false);

  // The phone drops. It asks where to continue and resumes there.
  const resumed = await call({ port: env.port, ca: env.ca, path: `/api/v1/uploads/${uploadId}`, token: env.token });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.offset, 4);
  const rest = await call({
    port: env.port,
    ca: env.ca,
    method: "PATCH",
    path: `/api/v1/uploads/${uploadId}`,
    token: env.token,
    offset: 4,
    raw: new Uint8Array([5, 6, 7, 8, 9]),
  });
  assert.equal(rest.status, 200);
  assert.equal(rest.body.offset, 9);
  assert.equal(rest.body.complete, true);

  // A reply carries the upload; Main resolves it to the staged file for the window.
  env.relay.watchTask("task-1");
  env.relay.publishDetail(1, {
    taskId: "task-1",
    detail: {
      taskId: "task-1",
      title: "A running task",
      status: "done",
      items: [],
      olderItemsOmitted: false,
      canReply: true,
      canStop: false,
      pending: null,
    },
  });
  env.setAnswer(async (action) => {
    assert.equal(action.files?.length, 1);
    assert.equal(action.files?.[0]?.fileName, "photo.jpg");
    assert.equal(action.files?.[0]?.bytes, 9);
    assert.deepEqual([...await readFile(action.files![0]!.path)], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    env.relay.resolveAction(1, { actionId: action.actionId, outcome: "done", commandId: "cmd-1" });
  });
  const reply = await call({
    port: env.port,
    ca: env.ca,
    method: "POST",
    path: "/api/v1/tasks/task-1/actions",
    token: env.token,
    body: { action: "reply", text: "Here is the photo.", uploads: [{ uploadId }] },
  });
  assert.equal(reply.status, 200);
  assert.equal(env.sentActions.length, 1);
  assert.equal(env.sentActions[0]?.request.uploads?.[0]?.uploadId, uploadId);

  // A device cannot attach another device's upload, and an incomplete one is refused.
  const other = await call({
    port: env.port,
    ca: env.ca,
    method: "POST",
    path: "/api/v1/uploads",
    token: env.token,
    body: { fileName: "other.bin", mime: "application/octet-stream", size: 4 },
  });
  assert.equal(other.status, 201);
  const incomplete = await call({
    port: env.port,
    ca: env.ca,
    method: "POST",
    path: "/api/v1/tasks/task-1/actions",
    token: env.token,
    body: { action: "reply", text: "x", uploads: [{ uploadId: other.body.uploadId }] },
  });
  assert.equal(incomplete.status, 200);
  assert.equal(incomplete.body.outcome, "refused");
  assert.equal((await call({ port: env.port, ca: env.ca, path: `/api/v1/uploads/${uploadId}` })).status, 401);
});
