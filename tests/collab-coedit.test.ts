// Run with: pnpm exec tsx --test tests/collab-coedit.test.ts
// specs/collab-coediting.md: two in-process peers co-edit one file through the real CollabController
// and its HTTPS listener on 127.0.0.1. The host peer is the sharing window's HostCoeditSession (its
// bridge calls the controller the way the IPC glue does); the guest is the guest page's client module
// talking HTTPS. Edits made concurrently on both sides converge.
import assert from "node:assert/strict";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { checkServerIdentity } from "node:tls";
import test, { type TestContext } from "node:test";
import type { RemoteControlInterfaceOption } from "../packages/shared/src/index.ts";
import { COLLAB_COEDIT_OUTBOX_MAX_MESSAGES, COLLAB_COEDIT_STOPPED, COLLAB_COEDIT_TOO_LARGE } from "../packages/shared/src/collab-coedit.ts";
import { coeditToBase64 } from "../packages/shared/src/collab-coedit-peer.ts";
import { CollabController } from "../packages/desktop/src/main/collab/collabController.ts";
import { createRemoteControlCertificate, type RemoteControlCertificate } from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";
import { CoeditGuestClient, type CoeditTransport } from "../packages/desktop/src/renderer/collab-guest/coeditClient.ts";
import { HostCoeditSession } from "../packages/ui/src/collab/coedit/hostCoeditSession.ts";

const LOOPBACK_ONLY: RemoteControlInterfaceOption[] = [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }];
const SHARING_WINDOW = 7;
let certificate: Promise<RemoteControlCertificate> | null = null;
const testCertificate = () => (certificate ??= createRemoteControlCertificate("127.0.0.1"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

function call(options: { port: number; ca: string; method: string; path: string; token?: string; body?: unknown; raw?: string; signal?: AbortSignal }) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const payload = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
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
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            // not JSON
          }
          resolve({ status: response.statusCode ?? 0, body });
        });
      },
    );
    request.on("error", reject);
    options.signal?.addEventListener("abort", () => request.destroy(new Error("aborted")), { once: true });
    if (payload) request.write(payload);
    request.end();
  });
}

async function setUp(t: TestContext) {
  const cert = await testCertificate();
  const port = await freePort();
  let host: HostCoeditSession | null = null;
  const controller = new CollabController({
    listInterfaces: () => LOOPBACK_ONLY,
    now: () => Date.now(),
    logger: { info: () => {}, warn: () => {} },
    onStateChanged: () => {},
    sendGuestPrompt: () => true,
    createCertificate: async () => cert,
    // The IPC glue hands guest messages to the sharing window; here the window is in-process.
    sendDocToHost: (windowId, payload) => {
      if (windowId !== SHARING_WINDOW) return false;
      queueMicrotask(() => host?.receive(payload));
      return true;
    },
    loadCoeditScript: async () => "/* coedit */",
  });
  t.after(() => controller.shutdown());
  const state = await controller.start(SHARING_WINDOW, { taskId: "task-1", title: "Refactor", address: "127.0.0.1", port });
  assert.ok(state.session, state.error ?? "sharing did not start");
  const sessionId = state.session.sessionId;
  const api = (options: Omit<Parameters<typeof call>[0], "port" | "ca">) => call({ port, ca: cert.certificatePem, ...options });
  const code = controller.getState(SHARING_WINDOW).session?.pairing?.code ?? "";
  const joined = await api({ method: "POST", path: "/api/v1/join", body: { code, name: "Sam" } });
  assert.equal(joined.status, 200);
  const token = String((joined.body as { token: string }).token);
  const ended: string[] = [];
  const hosts: HostCoeditSession[] = [];
  // Awareness keeps a timer per peer: every peer is destroyed when the test ends.
  t.after(() => {
    for (const each of hosts) each.stop();
  });
  const openHost = async (text: string, docId = "doc-1") => {
    host = new HostCoeditSession(
      {
        openCollabDoc: async (request) => controller.openDoc(SHARING_WINDOW, request),
        closeCollabDoc: (request) => controller.closeDoc(SHARING_WINDOW, request),
        sendCollabDocMessages: (payload) => void controller.docToGuest(SHARING_WINDOW, payload),
      },
      sessionId,
      docId,
      "api.ts",
      text,
      () => controller.getState(SHARING_WINDOW).session?.guest?.name ?? "Guest",
      (reason) => ended.push(reason),
    );
    hosts.push(host);
    assert.equal(await host.start(), true);
    return host;
  };
  const transport: CoeditTransport = {
    get: (path, signal) => api({ method: "GET", path: `/api/v1/${path}`, token, signal }),
    post: (path, body) => api({ method: "POST", path: `/api/v1/${path}`, token, body }),
  };
  const guestEnded: Array<string | null> = [];
  const guest = new CoeditGuestClient(transport, { name: "Pretends to be Host", color: "#000" }, { onEnded: (reason) => guestEnded.push(reason) });
  const loop = new AbortController();
  t.after(() => {
    loop.abort();
    guest.destroy();
  });
  return { controller, api, token, sessionId, openHost, guest, loop, ended, guestEnded };
}

async function until(check: () => boolean, what: string, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

test("the guest receives the host's text, and concurrent edits on both sides converge", async (t) => {
  const s = await setUp(t);
  const host = await s.openHost("export function fetchUser(id) {\n  return id;\n}\n");
  const view = await s.api({ method: "GET", path: "/api/v1/view", token: s.token });
  assert.deepEqual((view.body as { doc: unknown }).doc, { docId: "doc-1", name: "api.ts" }, "the task page offers the shared file by name only");
  void s.guest.run(s.loop.signal);
  await until(() => s.guest.peer?.text.toString() === host.peer.text.toString(), "the initial sync");

  // Both type at the same moment, before either sees the other's edit.
  host.peer.text.insert(0, "// host\n");
  s.guest.peer!.text.insert(s.guest.peer!.text.length, "// guest\n");
  host.peer.text.insert(host.peer.text.toString().indexOf("fetchUser"), "load");
  s.guest.peer!.text.insert(s.guest.peer!.text.toString().indexOf("fetchUser"), "re");
  await until(() => s.guest.peer!.text.toString() === host.peer.text.toString(), "convergence");
  const text = host.peer.text.toString();
  assert.ok(text.startsWith("// host\n"));
  assert.ok(text.endsWith("// guest\n"));
  assert.ok(/(loadre|reload)fetchUser/u.test(text), "both inserts at the same position are kept");

  // The guest labels itself "Pretends to be Host"; the host sees the session's guest name.
  await until(() => [...host.peer.awareness.getStates().entries()].some(([id]) => id !== host.peer.doc.clientID), "the guest's awareness");
  const guestState = [...host.peer.awareness.getStates().entries()].find(([id]) => id !== host.peer.doc.clientID)![1] as { user: { name: string } };
  assert.equal(guestState.user.name, "Sam (guest)");

  host.stop();
  assert.deepEqual(s.ended, [COLLAB_COEDIT_STOPPED]);
  await until(() => s.guestEnded.includes(COLLAB_COEDIT_STOPPED), "the guest seeing the end");
  const after = await s.api({ method: "GET", path: "/api/v1/view", token: s.token });
  assert.equal((after.body as { doc: unknown }).doc, null);
});

test("a guest page that opens before anything is shared waits (long-poll) and syncs once the host shares a file", async (t) => {
  const s = await setUp(t);
  let requests = 0;
  const counting: CoeditTransport = {
    get: (path, signal) => {
      requests += 1;
      return s.api({ method: "GET", path: `/api/v1/${path}`, token: s.token, signal });
    },
    post: (path, body) => s.api({ method: "POST", path: `/api/v1/${path}`, token: s.token, body }),
  };
  const early = new CoeditGuestClient(counting, { name: "Sam", color: "#000" });
  const loop = new AbortController();
  t.after(() => {
    loop.abort();
    early.destroy();
  });
  void early.run(loop.signal);
  await sleep(600);
  assert.ok(requests <= 3, `the guest waits instead of polling in a loop (${requests} requests)`);
  const host = await s.openHost("late share\n");
  await until(() => early.peer?.text.toString() === host.peer.text.toString(), "the sync after sharing");
});

test("guest posts: 409 without an open file or for another file, 400 invalid, 413 too large", async (t) => {
  const s = await setUp(t);
  const message = coeditToBase64(new Uint8Array([0, 0, 1, 0]));
  assert.equal((await s.api({ method: "POST", path: "/api/v1/doc", token: s.token, body: { docId: "doc-1", messages: [message] } })).status, 409);
  await s.openHost("x");
  assert.equal((await s.api({ method: "POST", path: "/api/v1/doc", token: s.token, body: { docId: "other", messages: [message] } })).status, 409);
  assert.equal((await s.api({ method: "POST", path: "/api/v1/doc", token: s.token, body: { docId: "doc-1", messages: ["not base64!"] } })).status, 400);
  assert.equal((await s.api({ method: "POST", path: "/api/v1/doc", token: s.token, body: { docId: "doc-1", messages: [message], extra: 1 } })).status, 400);
  const huge = JSON.stringify({ docId: "doc-1", messages: ["A".repeat(1024 * 1024 + 10)] });
  assert.equal((await s.api({ method: "POST", path: "/api/v1/doc", token: s.token, raw: huge })).status, 413);
  assert.equal((await s.api({ method: "GET", path: "/api/v1/doc" })).status, 401, "a token is required");
});

test("an outbox overflow makes the guest start again and still converge", async (t) => {
  const s = await setUp(t);
  const host = await s.openHost("start\n");
  void s.guest.run(s.loop.signal);
  await until(() => s.guest.peer?.text.toString() === "start\n", "the initial sync");
  const firstPeer = s.guest.peer;
  // Stop the guest's polling while the host produces more messages than the outbox keeps.
  s.loop.abort();
  await sleep(50);
  for (let index = 0; index < COLLAB_COEDIT_OUTBOX_MAX_MESSAGES + 10; index += 1) host.peer.text.insert(host.peer.text.length, "x");
  await sleep(50);
  const loop = new AbortController();
  t.after(() => loop.abort());
  void s.guest.run(loop.signal);
  await until(() => s.guest.peer !== firstPeer && s.guest.peer?.text.toString() === host.peer.text.toString(), "resync", 10_000);
  assert.equal(host.peer.text.length, "start\n".length + COLLAB_COEDIT_OUTBOX_MAX_MESSAGES + 10);
});

test("the host stops co-editing when a guest makes the text too large; removing the guest ends it too", async (t) => {
  const s = await setUp(t);
  const host = await s.openHost("small");
  void s.guest.run(s.loop.signal);
  await until(() => s.guest.peer?.text.toString() === "small", "the initial sync");
  const big = "y".repeat(200_000);
  for (let index = 0; index < 5; index += 1) s.guest.peer!.text.insert(0, big);
  await until(() => s.ended.length > 0, "the size limit", 10_000);
  assert.deepEqual(s.ended, [COLLAB_COEDIT_TOO_LARGE]);
  assert.equal(host.active, false);
  assert.equal(s.controller.getState(SHARING_WINDOW).session?.doc, null);

  const second = await s.openHost("again", "doc-2");
  await s.controller.removeGuest();
  assert.equal(s.controller.getState(SHARING_WINDOW).session?.doc, null, "the guest left: Main closed the document");
  assert.equal(second.active, true, "the sharing window learns it from Main's state (CollabHost) and ends its side");
});
