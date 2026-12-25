// Run with: pnpm exec tsx --test tests/remote-control-answer-grant.row3203.test.ts
// Row 3203 first slice (specs/remote-control.md, "Answering agent questions"): a plain-text answer
// needs orchestration:operate AND the per-device Answer agent questions switch, re-checked by Main
// on every answer request. Secret and plan questions stay Mac-only (the window's
// existing canAnswer re-validation, packages/ui/test/remoteControl.test.ts). One real loopback
// listener over pinned HTTPS; the relay is the window boundary, as in the other listener tests.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Script } from "node:vm";
import { JSDOM } from "jsdom";
import type { RemoteControlAction, RemoteControlState } from "../packages/shared/src/index.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { RemoteControlUploads } from "../packages/desktop/src/main/remoteControl/remoteControlUploads.ts";
import { REMOTE_CONTROL_WEB_ASSETS } from "../packages/desktop/src/main/remoteControl/remoteControlWebAssets.ts";
import { REMOTE_CONTROL_APP_JS } from "../packages/desktop/src/main/remoteControl/remoteControlWebScript.ts";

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

function call(options: { port: number; ca: string; method?: string; path: string; token?: string; body?: unknown; raw?: Uint8Array; offset?: number }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? options.raw : Buffer.from(JSON.stringify(options.body));
    const request = httpsRequest(
      {
        host: "127.0.0.1", port: options.port, method: options.method ?? "GET", path: options.path, ca: options.ca,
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

async function setUp(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-answer-grant-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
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
    hostInfo: () => ({ name: "Host A", version: "test" }),
    uploadsPath: join(home, "uploads"),
  });
  await controller.initialize();
  t.after(() => controller.shutdown());
  assert.equal((await controller.configure({ enabled: true, address: "127.0.0.1", port })).running, true);
  const stored = JSON.parse(await readFile(join(home, "remote-control.json"), "utf8")) as { certificatePem: string };
  relay.setActive(true);
  relay.publishTasks(1, [{ taskId: "task-1", title: "A task with a question", project: "orvlet", remote: false, status: "question", since: 1 }]);
  const pair = async (scopes: string[] | undefined, deviceName: string) => {
    const pairing = await controller.startPairing(scopes);
    assert.ok(pairing.pairing);
    const paired = await call({ port, ca: stored.certificatePem, method: "POST", path: "/api/v1/pair", body: { code: pairing.pairing.code, deviceName } });
    assert.equal(paired.status, 200);
    const device = paired.body.device as { id: string };
    return { token: String(paired.body.token), deviceId: device.id };
  };
  const answer = (token: string) =>
    call({ port, ca: stored.certificatePem, method: "POST", path: "/api/v1/tasks/task-1/actions", token, body: { action: "answer", interactionId: "q1", text: "use main" } });
  const session = (token: string) => call({ port, ca: stored.certificatePem, path: "/api/v1/session", token });
  const uploadFile = async (token: string, fileName: string, bytes: Uint8Array) => {
    const begun = await call({
      port, ca: stored.certificatePem, method: "POST", path: "/api/v1/uploads", token,
      body: { fileName, mime: "text/plain", size: bytes.byteLength },
    });
    assert.equal(begun.status, 201);
    const uploadId = String(begun.body.uploadId);
    const patched = await call({
      port, ca: stored.certificatePem, method: "PATCH", path: `/api/v1/uploads/${uploadId}`, token,
      offset: 0, raw: bytes,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.complete, true);
    return uploadId;
  };
  return { home, controller, relay, port, ca: stored.certificatePem, sentActions, pair, answer, session, uploadFile };
}

test("answer grant: off by default, Main refuses before any window, on allows, off again cuts at once", async (t) => {
  const env = await setUp(t);
  const phone = await env.pair(undefined, "Answer phone");
  assert.equal(((await env.session(phone.token)).body.access as Record<string, boolean>).answerQuestions, false, "the session says the grant is off");
  const refused = await env.answer(phone.token);
  assert.equal(refused.status, 200);
  assert.equal(refused.body.outcome, "refused");
  assert.match(String(refused.body.message), /may not answer questions/u);
  assert.equal(env.sentActions.length, 0, "nothing reached the window");
  // Approvals are not behind this switch: an approve still relays to the window for its re-validation.
  const approve = await call({ port: env.port, ca: env.ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token: phone.token, body: { action: "approve", interactionId: "p1" } });
  assert.equal(approve.body.outcome, "done");
  assert.equal(env.sentActions.length, 1, "the approval reached the window without the answer grant");
  await env.controller.setPhoneAccess(phone.deviceId, { workspace: false, schedules: false, settings: false, answerQuestions: true });
  assert.equal((env.controller.getState().devices[0]?.phoneAccess as Record<string, boolean> | undefined)?.answerQuestions, true, "Settings state shows the grant on");
  assert.equal(((await env.session(phone.token)).body.access as Record<string, boolean>).answerQuestions, true);
  const allowed = await env.answer(phone.token);
  assert.equal(allowed.body.outcome, "done");
  assert.equal(env.sentActions.length, 2, "the answer reached the window once granted");
  assert.equal(env.sentActions[1]?.request.action, "answer");
  await env.controller.setPhoneAccess(phone.deviceId, { workspace: false, schedules: false, settings: false, answerQuestions: false });
  assert.equal((await env.answer(phone.token)).body.outcome, "refused", "switching off cuts answering with the next request");
  assert.equal(env.sentActions.length, 2, "nothing else reached the window");
});

for (const restore of [false, true]) {
  test(`revoking the answer grant during attachment resolution prevents window delivery (restore=${restore})`, async (t) => {
    const env = await setUp(t);
    const phone = await env.pair(undefined, "Question phone");
    const access = { workspace: false, schedules: false, settings: false, answerQuestions: true };
    await env.controller.setPhoneAccess(phone.deviceId, access);
    const device = { id: phone.deviceId };
    const file = await env.controller.beginUpload(device, { fileName: "answer.txt", mime: "text/plain", size: 1 });
    assert.ok(file);
    assert.ok((await env.controller.appendUpload(device, file.uploadId, 0, new Uint8Array([7]))).ok);
    const resolveFiles = RemoteControlUploads.prototype.resolveCompleted;
    let revoked = false;
    const resolveMock = t.mock.method(RemoteControlUploads.prototype, "resolveCompleted", async function (
      this: RemoteControlUploads, ...args: Parameters<typeof resolveFiles>
    ) {
      const files = await resolveFiles.apply(this, args);
      assert.equal(files?.length, 1);
      await env.controller.setPhoneAccess(phone.deviceId, { ...access, answerQuestions: false });
      if (restore) await env.controller.setPhoneAccess(phone.deviceId, access);
      revoked = true;
      return files;
    });
    const result = await call({
      port: env.port, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
      body: { action: "answer", interactionId: "q1", text: "use main", uploads: [{ uploadId: file.uploadId }] },
    });
    resolveMock.mock.restore();
    assert.ok(revoked);
    assert.equal(result.body.outcome, "refused");
    assert.equal(env.sentActions.length, 0);
    if (restore) {
      // Even a retry after restore with the pre-revocation upload is refused.
      const retry = await call({
        port: env.port, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
        body: { action: "answer", interactionId: "q1", text: "use main", uploads: [{ uploadId: file.uploadId }] },
      });
      assert.equal(retry.body.outcome, "refused");
      assert.equal(env.sentActions.length, 0);
    }
  });
}

test("an enabled answer grant cannot relay a watched secret to the owning window", async (t) => {
  const env = await setUp(t);
  const phone = await env.pair(undefined, "Cards phone");
  await env.controller.setPhoneAccess(phone.deviceId, { workspace: false, schedules: false, settings: false, answerQuestions: true });
  const taskId = "task-1";
  assert.ok(env.relay.watchTask(taskId));
  const publish = (secret: boolean) => env.relay.publishDetail(1, {
    taskId,
    detail: {
      taskId, title: "Question", status: "question", canStop: false, canReply: false,
      items: [], olderItemsOmitted: false,
      pending: { kind: "question", interactionId: "q1", prompt: "Answer on Mac", canAnswer: !secret,
        ...(secret ? { questionKind: "secret" as const } : {}) },
    },
  });
  publish(true);
  const result = await env.answer(phone.token);
  assert.equal(result.body.outcome, "refused");
  assert.match(String(result.body.message), /Secrets are never sent/u);
  assert.equal(env.sentActions.length, 0);
  publish(false);
  assert.equal((await env.answer(phone.token)).body.outcome, "done");
  assert.equal(env.sentActions.length, 1);
});

test("answer grant: the switch never replaces the operate scope", async (t) => {
  const env = await setUp(t);
  const readOnly = await env.pair(["orchestration:read"], "Read-only phone");
  await env.controller.setPhoneAccess(readOnly.deviceId, { workspace: false, schedules: false, settings: false, answerQuestions: true });
  assert.equal((await env.answer(readOnly.token)).status, 403, "operate is still required on top of the switch");
  assert.equal(env.sentActions.length, 0);
});

test("row 3203 page: the answer form is gated on the session grant and secrets stay on the Mac", () => {
  const script = REMOTE_CONTROL_WEB_ASSETS["/app.js"]!.body;
  assert.doesNotThrow(() => new Script(script));
  assert.match(script, /state\.access && state\.access\.answerQuestions/u, "the form reads the session grant");
  assert.match(script, /may not answer questions/u, "an ungranted device is told how to allow it");
  assert.match(script, /Answer this question on your Mac\./u, "a question that cannot take a plain answer stays on the Mac on every grant");
});

test("an answer switch wakes that device's detail poll without changing the shared task", async (t) => {
  const env = await setUp(t);
  const first = await env.pair(undefined, "Operator");
  const second = await env.pair(["orchestration:read"], "Reader");
  const read = (token: string, query: string) =>
    call({ port: env.port, ca: env.ca, path: "/api/v1/tasks/task-1" + query, token });
  const initial = await read(first.token, "?answerQuestions=0");
  assert.equal(initial.status, 200);
  assert.equal(initial.body.answerQuestions, false);
  assert.equal(typeof initial.body.version, "number");
  const version = initial.body.version;
  const poll = (token: string, flag: number) => read(token, "?answerQuestions=" + flag + "&after=" + version);
  const firstReply = poll(first.token, 0);
  const secondReply = poll(second.token, 0);
  const switchOn = (device: typeof first) =>
    env.controller.setPhoneAccess(device.deviceId, { workspace: false, schedules: false, settings: false, answerQuestions: true });
  const deadline = async (reply: typeof firstReply) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([reply, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("grant change did not wake the poll")), 2_000);
      })]);
    } finally {
      clearTimeout(timer);
    }
  };
  await switchOn(first);
  assert.equal(initial.body.answerAccessVersion, 0);
  assert.deepEqual((await deadline(firstReply)).body, { ...initial.body, answerQuestions: true, answerAccessVersion: 1 });
  const late = await deadline(poll(first.token, 0));
  assert.equal(late.body.answerQuestions, true);
  await switchOn(second);
  assert.deepEqual((await deadline(secondReply)).body, { ...initial.body, answerQuestions: true, answerAccessVersion: 1 });
  await env.controller.setPhoneAccess(first.deviceId, { workspace: false, schedules: false, settings: false, answerQuestions: false });
  await switchOn(first);
  const restored = await deadline(read(first.token, "?answerQuestions=1&answerAccessVersion=1&after=" + version));
  assert.deepEqual(restored.body, { ...initial.body, answerQuestions: true, answerAccessVersion: 3 });
  assert.equal((await env.answer(second.token)).status, 403);
  assert.equal((await read(first.token, "")).body.answerQuestions, undefined);
  assert.equal(env.sentActions.length, 0);
});

test("uploads completed before answer revoke+restore cannot be attached before polling, while plain replies still work", async (t) => {
  const env = await setUp(t);
  const phone = await env.pair(undefined, "Stale upload phone");
  const access = { workspace: false, schedules: false, settings: false, answerQuestions: true };

  // Upload started before answer permission is granted cannot be attached to an answer once granted,
  // even without any prior task detail poll.
  const beforeGrant = await env.uploadFile(phone.token, "before-grant.txt", new Uint8Array([1, 2]));
  await env.controller.setPhoneAccess(phone.deviceId, access);
  const refusedBeforeGrant = await call({
    port: env.port, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
    body: { action: "answer", interactionId: "q1", text: "use main", uploads: [{ uploadId: beforeGrant }] },
  });
  assert.equal(refusedBeforeGrant.body.outcome, "refused");
  assert.equal(env.sentActions.length, 0);

  // Upload completed under the enabled grant, then revoke+restore before the phone ever polls.
  const beforeRevoke = await env.uploadFile(phone.token, "before-revoke.txt", new Uint8Array([3, 4]));
  await env.controller.setPhoneAccess(phone.deviceId, { ...access, answerQuestions: false });
  await env.controller.setPhoneAccess(phone.deviceId, access);
  const refusedStale = await call({
    port: env.port, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
    body: { action: "answer", interactionId: "q1", text: "use main", uploads: [{ uploadId: beforeRevoke }] },
  });
  assert.equal(refusedStale.body.outcome, "refused");
  assert.equal(env.sentActions.length, 0);

  // Plain reply uploads are unaffected by answer grant state or toggles.
  const replyBeforeGrant = await call({
    port: env.port, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
    body: { action: "reply", text: "plain reply 1", uploads: [{ uploadId: beforeGrant }] },
  });
  assert.equal(replyBeforeGrant.body.outcome, "done");
  assert.equal(env.sentActions.length, 1);
  assert.equal(env.sentActions[0]?.files?.[0]?.uploadId, beforeGrant);

  const replyAfterToggle = await call({
    port: env.port, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
    body: { action: "reply", text: "plain reply 2", uploads: [{ uploadId: beforeRevoke }] },
  });
  assert.equal(replyAfterToggle.body.outcome, "done");
  assert.equal(env.sentActions.length, 2);
  assert.equal(env.sentActions[1]?.files?.[0]?.uploadId, beforeRevoke);

  // A fresh upload started after permission was restored attaches cleanly to the answer.
  const afterRestore = await env.uploadFile(phone.token, "after-restore.txt", new Uint8Array([5, 6]));
  const accepted = await call({
    port: env.port, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
    body: { action: "answer", interactionId: "q1", text: "use main", uploads: [{ uploadId: afterRestore }] },
  });
  assert.equal(accepted.body.outcome, "done");
  assert.equal(env.sentActions.length, 3);
  assert.equal(env.sentActions[2]?.files?.[0]?.uploadId, afterRestore);
});

test("answer upload grant version survives listener toggle and controller restart while keeping trusted owner routing", async (t) => {
  const env = await setUp(t);
  const phone = await env.pair(undefined, "Restart phone");
  const access = { workspace: false, schedules: false, settings: false, answerQuestions: true };
  await env.controller.setPhoneAccess(phone.deviceId, access);
  const preRevoke = await env.uploadFile(phone.token, "pre-revoke.txt", new Uint8Array([10, 11]));
  await env.controller.setPhoneAccess(phone.deviceId, { ...access, answerQuestions: false });
  await env.controller.setPhoneAccess(phone.deviceId, access);
  const postRestore = await env.uploadFile(phone.token, "post-restore.txt", new Uint8Array([12, 13]));

  // Listener off+on must not reset answerAccessVersion.
  assert.equal((await env.controller.configure({ enabled: false, address: "127.0.0.1", port: env.port })).running, false);
  const portAfterToggle = await freePort();
  assert.equal((await env.controller.configure({ enabled: true, address: "127.0.0.1", port: portAfterToggle })).running, true);
  assert.equal(env.controller.answerAccess(phone.deviceId).version, 3);
  env.relay.publishTasks(1, [{ taskId: "task-1", title: "A task with a question", project: "orvlet", remote: false, status: "question", since: 1 }]);
  const refusedAfterToggle = await call({
    port: portAfterToggle, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
    body: { action: "answer", interactionId: "q1", text: "stale", uploads: [{ uploadId: preRevoke }] },
  });
  assert.equal(refusedAfterToggle.body.outcome, "refused");
  assert.equal(env.sentActions.length, 0);

  // Full controller restart on the same home folder with two competing windows:
  // Window 1 reports task-1 first (trusted sticky owner), Window 2 is frontmost and also reports task-1.
  await env.controller.shutdown();
  const restartedPort = await freePort();
  const routed: Array<{ windowId: number; action: RemoteControlAction }> = [];
  let restartedController!: RemoteControlController;
  const restartedRelay = new RemoteControlRelay({
    now: Date.now,
    windowOrder: () => [2, 1],
    sendWindowState: () => {},
    sendAction: (windowId, action) => {
      routed.push({ windowId, action });
      queueMicrotask(() => restartedRelay.resolveAction(windowId, { actionId: action.actionId, outcome: "done" }));
      return true;
    },
    sendStart: () => true,
    sentMessages: () => restartedController.sentMessages(),
  });
  restartedController = new RemoteControlController({
    store: new RemoteControlStore(join(env.home, "remote-control.json"), fakeEncryption),
    relay: restartedRelay,
    listInterfaces: () => [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    hostInfo: () => ({ name: "Host A", version: "test" }),
    uploadsPath: join(env.home, "uploads"),
  });
  t.after(() => restartedController.shutdown());
  await restartedController.initialize({ start: false });
  assert.equal((await restartedController.configure({ enabled: true, address: "127.0.0.1", port: restartedPort })).running, true);
  assert.equal(restartedController.answerAccess(phone.deviceId).version, 3);
  restartedRelay.publishTasks(1, [{ taskId: "task-1", title: "Owner task", project: "orvlet", remote: false, status: "question", since: 1 }]);
  restartedRelay.publishTasks(2, [{ taskId: "task-1", title: "Competing window", project: "orvlet", remote: false, status: "question", since: 2 }]);

  // Pre-revocation upload remains refused after restart.
  const refusedAfterRestart = await call({
    port: restartedPort, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
    body: { action: "answer", interactionId: "q1", text: "stale", uploads: [{ uploadId: preRevoke }] },
  });
  assert.equal(refusedAfterRestart.body.outcome, "refused");
  assert.equal(routed.length, 0);

  // Post-restore upload persists across restart and routes strictly to trusted owner window 1.
  const allowedAfterRestart = await call({
    port: restartedPort, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
    body: { action: "answer", interactionId: "q1", text: "still valid", uploads: [{ uploadId: postRestore }] },
  });
  assert.equal(allowedAfterRestart.body.outcome, "done");
  assert.equal(routed.length, 1);
  assert.equal(routed[0]?.windowId, 1, "answer routes only to sticky owner window 1, not frontmost window 2");
  assert.equal(routed[0]?.action.files?.[0]?.uploadId, postRestore);

  // Unclaimed pre-revocation upload can still attach to a plain reply after restart, routed to owner window 1.
  const replyAfterRestart = await call({
    port: restartedPort, ca: env.ca, token: phone.token, method: "POST", path: "/api/v1/tasks/task-1/actions",
    body: { action: "reply", text: "reply survives restart", uploads: [{ uploadId: preRevoke }] },
  });
  assert.equal(replyAfterRestart.body.outcome, "done");
  assert.equal(routed.length, 2);
  assert.equal(routed[1]?.windowId, 1);
  assert.equal(routed[1]?.action.files?.[0]?.uploadId, preRevoke);
});

test("phone web script: updateDetail preserves reply uploads across polls while a question is pending without grant, and clears on key or relevant permission change", async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: "https://mac.local:8443/#/tasks/task-1",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.localStorage.setItem("orvlet-remote-control-token", "tok");
  window.confirm = () => true;
  window.scrollTo = () => undefined;
  Object.defineProperty(window, "crypto", { value: globalThis.crypto, configurable: true });

  const jsonResponse = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  const detailWaiters: Array<(body: unknown) => void> = [];
  const pushDetailPoll = async (body: unknown) => {
    for (let i = 0; i < 100 && detailWaiters.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(detailWaiters.length > 0, "expected an active detail poll");
    detailWaiters.shift()!(body);
    await new Promise((resolve) => setTimeout(resolve, 30));
  };

  let uploadSeq = 0;
  let holdPatch: { release: () => void; aborted: boolean } | null = null;
  const postedActions: Array<Record<string, unknown>> = [];

  (window as unknown as { fetch: unknown }).fetch = (input: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }) => {
    const path = String(input).replace("/api/v1/", "");
    const method = init?.method ?? "GET";
    if (path === "session") {
      return Promise.resolve(jsonResponse(200, {
        device: { id: "dev-1", name: "Phone" },
        host: { name: "Mac", version: "1" },
        grant: { scopes: ["orchestration:read", "orchestration:operate"] },
        access: { workspace: false, schedules: false, settings: false, answerQuestions: false },
      }));
    }
    if (path === "tasks" || path.startsWith("tasks?")) {
      return new Promise(() => undefined);
    }
    if (path.startsWith("tasks/task-1?")) {
      return new Promise((resolve, reject) => {
        const deliver = (body: unknown) => resolve(jsonResponse(200, body));
        detailWaiters.push(deliver);
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    if (path === "tasks/task-1/actions" && method === "POST") {
      postedActions.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return Promise.resolve(jsonResponse(200, { outcome: "done" }));
    }
    if (path === "uploads" && method === "POST") {
      uploadSeq += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { fileName: string; mime: string; size: number };
      return Promise.resolve(jsonResponse(201, {
        uploadId: `00000000-0000-0000-0000-${String(uploadSeq).padStart(12, "0")}`,
        fileName: body.fileName,
        mime: body.mime,
        size: body.size,
        offset: 0,
        complete: false,
      }));
    }
    if (path.startsWith("uploads/") && method === "PATCH") {
      if (holdPatch) {
        const gate = holdPatch;
        return new Promise((resolve, reject) => {
          const finish = () => resolve(jsonResponse(200, { offset: 5, complete: true }));
          const onAbort = () => {
            gate.aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          };
          if (init?.signal?.aborted) { onAbort(); return; }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
          gate.release = () => {
            init?.signal?.removeEventListener("abort", onAbort);
            finish();
          };
        });
      }
      return Promise.resolve(jsonResponse(200, { offset: 5, complete: true }));
    }
    return Promise.resolve(jsonResponse(404, { error: "not found" }));
  };

  window.eval(REMOTE_CONTROL_APP_JS);

  const settle = async (until: () => boolean, label: string) => {
    for (let i = 0; i < 150; i += 1) {
      if (until()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`timed out waiting for ${label}`);
  };

  const pickFile = (selector: string, name: string) => {
    const input = window.document.querySelector(selector) as HTMLInputElement | null;
    assert.ok(input, `expected ${selector}`);
    const file = new window.File(["hello"], name, { type: "text/plain" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
  };

  const makeDetail = (interactionId: string, opts: { canAnswer?: boolean; questionKind?: string } = {}) => ({
    taskId: "task-1",
    title: "Task with non-blocking question",
    status: "question",
    canStop: false,
    canReply: true,
    items: [],
    olderItemsOmitted: false,
    pending: {
      kind: "question",
      interactionId,
      prompt: `Prompt ${interactionId}`,
      canAnswer: opts.canAnswer ?? true,
      ...(opts.questionKind ? { questionKind: opts.questionKind } : {}),
    },
  });

  // 1. Initial poll: q1 pending without grant, canReply=true.
  await pushDetailPoll({ version: 1, state: "ready", detail: makeDetail("q1"), answerQuestions: false, answerAccessVersion: 0 });
  await settle(() => window.document.querySelector("#reply-files") !== null, "#reply-files");
  assert.ok(window.document.querySelector("#answer-grant-notice"));

  // Start an in-flight reply upload while q1 is pending without grant.
  holdPatch = { release: () => {}, aborted: false };
  pickFile("#reply-files", "reply.txt");
  await settle(() => window.document.querySelector("li[data-upload-id]") !== null, "in-flight reply upload");

  // Subsequent polls with the same question and unchanged ungranted permission must NOT abort or clear the reply upload.
  await pushDetailPoll({ version: 2, state: "ready", detail: makeDetail("q1"), answerQuestions: false, answerAccessVersion: 0 });
  assert.equal(holdPatch.aborted, false, "poll without permission change must not abort reply upload");
  assert.equal(window.document.querySelectorAll("li[data-upload-id]").length, 1);

  holdPatch.release();
  holdPatch = null;
  await settle(() => window.document.querySelector("li[data-complete='true']") !== null, "completed reply upload");

  // Another poll while still ungranted must keep the completed reply upload ready to send.
  await pushDetailPoll({ version: 3, state: "ready", detail: makeDetail("q1"), answerQuestions: false, answerAccessVersion: 0 });
  assert.equal(window.document.querySelectorAll("li[data-complete='true']").length, 1);

  // Send the reply with its staged attachment.
  const sendReply = Array.from(window.document.querySelectorAll("button")).find((button) => button.textContent === "Send");
  assert.ok(sendReply);
  sendReply.click();
  await settle(() => postedActions.length === 1, "reply action posted");
  assert.equal(postedActions[0]?.action, "reply");
  assert.equal((postedActions[0]?.uploads as Array<unknown> | undefined)?.length, 1);

  // 2. Granting answer permission (false -> true) IS a relevant permission state change and clears prior reply uploads.
  pickFile("#reply-files", "before-enable.txt");
  await settle(() => window.document.querySelector("li[data-complete='true']") !== null, "staged reply upload before enable");
  await pushDetailPoll({ version: 4, state: "ready", detail: makeDetail("q1"), answerQuestions: true, answerAccessVersion: 1 });
  await settle(() => window.document.querySelector("#answer-files") !== null, "#answer-files");
  assert.equal(window.document.querySelectorAll("li[data-upload-id]").length, 0, "enabling answer grant clears prior ungranted upload");

  // 3. With grant active: unchanged poll keeps answer upload; revoke+restore between polls clears it while preserving draft.
  const answerBox = window.document.querySelector("#answer") as HTMLTextAreaElement;
  answerBox.value = "keep my draft";
  answerBox.dispatchEvent(new window.Event("input", { bubbles: true }));
  pickFile("#answer-files", "answer.txt");
  await settle(() => window.document.querySelector(".pending li[data-complete='true']") !== null, "completed answer upload");
  await pushDetailPoll({ version: 5, state: "ready", detail: makeDetail("q1"), answerQuestions: true, answerAccessVersion: 1 });
  assert.equal(window.document.querySelectorAll(".pending li[data-complete='true']").length, 1);
  await pushDetailPoll({ version: 6, state: "ready", detail: makeDetail("q1"), answerQuestions: true, answerAccessVersion: 3 });
  assert.equal(window.document.querySelectorAll("li[data-upload-id]").length, 0, "revoke+restore between polls clears answer upload");
  assert.equal((window.document.querySelector("#answer") as HTMLTextAreaElement).value, "keep my draft");

  // 4. Switching question key clears uploads; on a Mac-only secret question, toggling answerQuestions leaves reply uploads intact.
  pickFile("#answer-files", "q1-only.txt");
  await settle(() => window.document.querySelector(".pending li[data-complete='true']") !== null, "q1 upload");
  await pushDetailPoll({ version: 7, state: "ready", detail: makeDetail("q2", { canAnswer: false, questionKind: "secret" }), answerQuestions: true, answerAccessVersion: 3 });
  assert.equal(window.document.querySelectorAll("li[data-upload-id]").length, 0, "switching to q2 clears q1 upload");

  pickFile("#reply-files", "reply-during-secret.txt");
  await settle(() => window.document.querySelector("li[data-complete='true']") !== null, "reply upload during secret");
  await pushDetailPoll({ version: 8, state: "ready", detail: makeDetail("q2", { canAnswer: false, questionKind: "secret" }), answerQuestions: false, answerAccessVersion: 4 });
  assert.equal(window.document.querySelectorAll("li[data-complete='true']").length, 1, "irrelevant grant toggle on Mac-only secret question keeps reply upload");
});
