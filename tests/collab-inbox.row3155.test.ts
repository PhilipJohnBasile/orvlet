// Run with: pnpm exec tsx --test tests/collab-inbox.row3155.test.ts
// specs/collab-guest-inbox-row3155.md: the real controller and loopback HTTPS listener for the
// view-only guest question inbox. Main transports the upload, the sharing window's answer holds it,
// and every failure, revoke and stop removes Main's temporary staging files.
import assert from "node:assert/strict";
import { request as httpsRequest } from "node:https";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity } from "node:tls";
import test, { type TestContext } from "node:test";
import type {
  CollabInboxCancel,
  CollabInboxUpload,
  RemoteControlInterfaceOption,
} from "../packages/shared/src/index.ts";
import { createCollabInboxOwner } from "../packages/services/src/collab-inbox/collabInboxOwner.ts";
import { CollabController } from "../packages/desktop/src/main/collab/collabController.ts";
import { CollabInboxStaging } from "../packages/desktop/src/main/collab/collabInboxStaging.ts";
import { COLLAB_WEB_ASSETS } from "../packages/desktop/src/main/collab/collabWebAssets.ts";
import {
  createRemoteControlCertificate,
  type RemoteControlCertificate,
} from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";

const LOOPBACK_ONLY: RemoteControlInterfaceOption[] = [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }];
const SHARING_WINDOW = 7;

let certificate: Promise<RemoteControlCertificate> | null = null;
const testCertificate = () => (certificate ??= createRemoteControlCertificate("127.0.0.1"));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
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
        agent: false,
        checkServerIdentity: (_host, cert) => checkServerIdentity("127.0.0.1", cert),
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

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png")]);
const pngBody = { name: "shot.png", mediaType: "image/png", dataBase64: PNG.toString("base64") };

async function setUp(t: TestContext, hooks: { upload?(upload: CollabInboxUpload): void; cancel?(cancel: CollabInboxCancel): void; timeoutMs?: number } = {}) {
  const cert = await testCertificate();
  const port = await freePort();
  const root = await mkdtemp(join(tmpdir(), "orvlet-inbox-main-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uploads: CollabInboxUpload[] = [];
  const cancellations: CollabInboxCancel[] = [];
  const controller = new CollabController({
    listInterfaces: () => LOOPBACK_ONLY,
    now: () => Date.now(),
    logger: { info: () => {}, warn: () => {} },
    onStateChanged: () => undefined,
    sendGuestPrompt: () => true,
    sendInboxUpload: (_windowId, upload) => {
      uploads.push(upload);
      hooks.upload?.(upload);
      return true;
    },
    cancelInboxUpload: (_windowId, cancel) => {
      cancellations.push(cancel);
      hooks.cancel?.(cancel);
      return true;
    },
    inboxHoldTimeoutMs: hooks.timeoutMs,
    inboxStaging: new CollabInboxStaging(join(root, "staging")),
    createCertificate: async () => cert,
  });
  t.after(() => controller.shutdown());
  const state = await controller.start(SHARING_WINDOW, { taskId: "task-1", title: "Fix the build", address: "127.0.0.1", port });
  assert.ok(state.session, state.error ?? "sharing did not start");
  const session = state.session;
  const api = (options: Omit<Parameters<typeof call>[0], "port" | "ca">) => call({ port, ca: cert.certificatePem, ...options });
  const joinGuest = async (name = "Sam") => {
    const code = controller.getState(SHARING_WINDOW).session?.pairing?.code ?? "";
    const joined = await api({ method: "POST", path: "/api/v1/join", body: { code, name } });
    assert.equal(joined.status, 200);
    return { token: String(joined.body.token), guest: joined.body.guest as { id: string; name: string } };
  };
  return { controller, port, ca: cert.certificatePem, api, joinGuest, session, uploads, cancellations };
}

test("the guest page offers the request form to a viewer and states the file limits", () => {
  const script = COLLAB_WEB_ASSETS["/app.js"]?.body ?? "";
  assert.match(script, /api\("inbox"/u);
  assert.match(script, /Send a request to the host/u);
  assert.match(script, /Up to four files, 10 MB/u);
  for (const mediaType of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
    assert.match(script, new RegExp(mediaType.replace("/", "\\/"), "u"));
  }
  const inboxIndex = script.indexOf("nodes.push(inboxComposer())");
  const viewerIndex = script.indexOf('if (view.role === "viewer") return nodes;');
  assert.ok(inboxIndex > 0 && viewerIndex > inboxIndex, "a viewer gets the host request form");
  assert.doesNotMatch(script, /api\("approve"|api\("answer"/u);
});

test("a view-only guest can hand the host one message and files; Main staging is deleted after the hold answer", async (t) => {
  const { controller, api, joinGuest, session, uploads } = await setUp(t);
  const guest = await joinGuest();
  await controller.setGuestRole(SHARING_WINDOW, guest.guest.id, "viewer");
  const pending = api({
    method: "POST",
    path: "/api/v1/inbox",
    token: guest.token,
    body: { text: "Please check this", files: [pngBody] },
  });
  await waitFor(() => uploads.length === 1, "the sharing window upload");
  const upload = uploads[0]!;
  assert.equal(upload.sessionId, session.sessionId);
  assert.equal(upload.taskId, "task-1");
  assert.equal(upload.guestId, guest.guest.id);
  assert.equal(upload.text, "Please check this");
  assert.equal(upload.files.length, 1);
  assert.equal(upload.files[0]?.name, "shot.png");
  assert.equal(upload.files[0]?.mediaType, "image/png");
  assert.equal(await exists(upload.files[0]!.path), true);
  controller.resolveInboxHold(SHARING_WINDOW, { requestId: upload.requestId, outcome: "held" });
  assert.deepEqual((await pending).body, { ok: true, held: true });
  await waitFor(async () => !(await exists(upload.files[0]!.path)), "staging deletion after the hold");
  // A viewer still cannot use the group or AI routes; the request route does not grant them.
  assert.equal((await api({ method: "POST", path: "/api/v1/comment", token: guest.token, body: { text: "hi" } })).status, 403);
  assert.equal((await api({ method: "POST", path: "/api/v1/suggest", token: guest.token, body: { text: "hi" } })).status, 403);
  assert.equal((await api({ method: "POST", path: "/api/v1/prompt", token: guest.token, body: { text: "hi" } })).status, 403);
  const view = await api({ path: "/api/v1/view", token: guest.token });
  assert.equal(view.body.role, "viewer");
  assert.deepEqual(view.body.feed, []);
});

test("strict bodies, file count, image type and 10 MB limits are refused before anything is held", async (t) => {
  const { api, joinGuest, uploads } = await setUp(t);
  const guest = await joinGuest();
  const post = (body: unknown) => api({ method: "POST", path: "/api/v1/inbox", token: guest.token, body });
  assert.equal((await post({ text: "hi", unexpected: true })).status, 400);
  assert.equal((await post({ text: "hi", files: [{ ...pngBody, dataBase64: "***" }] })).status, 400);
  assert.equal((await post({ text: "hi", files: Array.from({ length: 5 }, (_, index) => ({ ...pngBody, name: `f${index}.png` })) })).status, 400);
  assert.equal((await post({ text: "hi", files: [{ ...pngBody, dataBase64: Buffer.from("not a png").toString("base64") }] })).status, 400);
  assert.equal((await post({ text: "hi", files: [{ ...pngBody, mediaType: "image/svg+xml" }] })).status, 400);
  const oversized = Buffer.alloc(10 * 1024 * 1024 + 1, 1);
  assert.equal((await post({ text: "hi", files: [{ name: "big.bin", mediaType: "application/octet-stream", dataBase64: oversized.toString("base64") }] })).status, 413);
  assert.equal(uploads.length, 0);
});

test("a refused hold deletes the staging files; a late answer from another window is ignored", async (t) => {
  const { controller, api, joinGuest, uploads } = await setUp(t);
  const guest = await joinGuest();
  const first = api({ method: "POST", path: "/api/v1/inbox", token: guest.token, body: { text: "one", files: [pngBody] } });
  await waitFor(() => uploads.length === 1, "the first upload");
  controller.resolveInboxHold(SHARING_WINDOW + 1, { requestId: uploads[0]!.requestId, outcome: "held" });
  controller.resolveInboxHold(SHARING_WINDOW, { requestId: uploads[0]!.requestId, outcome: "refused", code: "held_limit", message: "The host's held-request inbox is full." });
  const refused = await first;
  assert.equal(refused.status, 413);
  assert.equal(refused.body.error, "The host's held-request inbox is full.");
  await waitFor(async () => !(await exists(uploads[0]!.files[0]!.path)), "staging deletion after refusal");
});

test("a client disconnect cancels the pending hold and deletes staging", async (t) => {
  const { port, ca, controller, joinGuest, uploads, cancellations } = await setUp(t);
  const guest = await joinGuest();
  const payload = JSON.stringify({ text: "disconnecting", files: [pngBody] });
  const request = httpsRequest({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/api/v1/inbox",
    ca,
    agent: false,
    checkServerIdentity: (_host, cert) => checkServerIdentity("127.0.0.1", cert),
    headers: {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${guest.token}`,
      "content-type": "application/json",
    },
  });
  request.on("error", () => undefined);
  request.write(payload);
  request.end();
  await waitFor(() => uploads.length === 1, "the pending upload");
  request.destroy();
  await waitFor(() => cancellations.length === 1, "the disconnect cancellation");
  await waitFor(async () => !(await exists(uploads[0]!.files[0]!.path)), "staging deletion after disconnect");
  assert.ok(controller.getState(SHARING_WINDOW).session, "the sharing session continues");
});

test("guest removal and Stop sharing cancel a pending upload and delete staging", async (t) => {
  const { controller, api, joinGuest, uploads, cancellations } = await setUp(t);
  const guest = await joinGuest();
  const first = api({ method: "POST", path: "/api/v1/inbox", token: guest.token, body: { text: "one", files: [pngBody] } }).catch(() => null);
  await waitFor(() => uploads.length === 1, "the first pending upload");
  await controller.removeGuest(SHARING_WINDOW, guest.guest.id);
  await first;
  await waitFor(() => cancellations.length === 1, "the removal cancellation");
  await waitFor(async () => !(await exists(uploads[0]!.files[0]!.path)), "staging deletion after removal");

  const secondGuest = await joinGuest("Alex");
  const second = api({ method: "POST", path: "/api/v1/inbox", token: secondGuest.token, body: { text: "two", files: [pngBody] } }).catch(() => null);
  await waitFor(() => uploads.length === 2, "the second pending upload");
  await controller.stop();
  await second;
  await waitFor(() => cancellations.length === 2, "the stop cancellation");
  await waitFor(async () => !(await exists(uploads[1]!.files[0]!.path)), "staging deletion after stop");
  assert.equal(controller.getState(SHARING_WINDOW).session, null);
});

test("real HTTP hold timeout cancels and fences a delayed Host hold, deletes staging and releases quota", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "inbox-timeout-host-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = createCollabInboxOwner({ rootDir: () => root, tasks: { sendPrompt: async () => {} } });
  t.after(() => owner.dispose());
  const scope = { taskId: "task-1", workspacePath: "/workspace", workspaceIdentity: "remote:ssh:host:/workspace", remoteSessionId: "lease-1" };
  let release!: () => void;
  let late: Promise<unknown> | undefined;
  const cancelled: Promise<unknown>[] = [];
  const state = await setUp(t, { timeoutMs: 30,
    upload(upload) {
      late = (async () => {
        await new Promise<void>((r) => { release = r; });
        const { taskId: _taskId, ...hold } = upload;
        return owner.hold({ ...hold, task: scope });
      })();
    },
    cancel(cancel) { cancelled.push(owner.cancel({ ...cancel, task: scope })); },
  });
  const guest = await state.joinGuest();
  const pending = state.api({ method: "POST", path: "/api/v1/inbox", token: guest.token, body: { text: "late", files: [pngBody] } });
  await waitFor(() => state.uploads.length === 1, "upload");
  const upload = state.uploads[0]!;
  assert.equal((await pending).status, 503);
  assert.equal(state.cancellations.length, 1, "timeout must emit exactly one correlated cancellation");
  assert.deepEqual(state.cancellations[0], { requestId: upload.requestId, sessionId: upload.sessionId });
  await Promise.all(cancelled);
  assert.equal(await exists(upload.files[0]!.path), false);
  release(); assert.equal((await late as { ok: boolean }).ok, false);
  assert.deepEqual(await owner.list({ sessionId: upload.sessionId, task: scope }), []);
  assert.deepEqual(await readdir(join(root, "held")).catch(() => []), []);
  // A late relay result cannot resurrect Main's expired pending request.
  state.controller.resolveInboxHold(SHARING_WINDOW, { requestId: upload.requestId, outcome: "held" });
  const { taskId: _taskId, ...hold } = upload;
  assert.equal((await owner.hold({ ...hold, files: [], requestId: "fresh", task: scope })).ok, true, "no reserved quota survives timeout");
});

test("timeout after the Host copied a request removes the held files before a delayed result returns", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "inbox-timeout-copied-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = createCollabInboxOwner({ rootDir: () => root, tasks: { sendPrompt: async () => {} } });
  t.after(() => owner.dispose());
  const task = { taskId: "task-1", workspacePath: "/workspace" };
  let copied: Promise<unknown> | undefined;
  let cancelled: Promise<unknown> | undefined;
  const state = await setUp(t, { timeoutMs: 80,
    upload(upload) { const { taskId: _taskId, ...hold } = upload; copied = owner.hold({ ...hold, task }); },
    cancel(cancel) { cancelled = owner.cancel({ ...cancel, task }); },
  });
  const guest = await state.joinGuest();
  const pending = state.api({ method: "POST", path: "/api/v1/inbox", token: guest.token, body: { text: "copied", files: [pngBody] } });
  await waitFor(() => !!copied, "Host copy");
  assert.equal((await copied as { ok: boolean }).ok, true);
  assert.equal((await pending).status, 503);
  assert.equal(state.cancellations.length, 1);
  await cancelled;
  assert.deepEqual(await owner.list({ sessionId: state.session.sessionId, task }), []);
  assert.deepEqual(await readdir(join(root, "held"), { recursive: true }).catch(() => []), []);
  state.controller.resolveInboxHold(SHARING_WINDOW, { requestId: state.uploads[0]!.requestId, outcome: "held" });
});
