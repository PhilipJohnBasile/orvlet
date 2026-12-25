// Run with: pnpm exec tsx --test tests/collab.test.ts
// specs/collab.md: pairing, the guest's permission boundaries, revoke, stop and quit, the transport
// checks, and the feed. Every listener binds 127.0.0.1 through a test-only interface list, so no
// Local Network prompt appears and nothing listens on another interface.
import assert from "node:assert/strict";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { checkServerIdentity } from "node:tls";
import test, { type TestContext } from "node:test";
import type {
  CollabGuestPrompt,
  CollabTaskView,
  RemoteControlInterfaceOption,
} from "../packages/shared/src/index.ts";
import { CollabController } from "../packages/desktop/src/main/collab/collabController.ts";
import {
  createRemoteControlCertificate,
  type RemoteControlCertificate,
} from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";
import { rawTlsRequest } from "./raw-tls-request.ts";

const LOOPBACK_ONLY: RemoteControlInterfaceOption[] = [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }];
const SHARING_WINDOW = 7;
const OTHER_WINDOW = 8;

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
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

function call(options: {
  port: number;
  ca: string;
  method?: string;
  path: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}): Promise<Reply> {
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
          ...options.headers,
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
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
        });
      },
    );
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

const settledTask: CollabTaskView = {
  title: "Fix the build",
  status: "done",
  items: [{ kind: "assistant", id: 1, text: "All green.", streaming: false, at: 1 }],
  olderItemsOmitted: false,
  waitingForHost: false,
  acceptsPrompt: true,
};

async function setUp(t: TestContext) {
  const cert = await testCertificate();
  const port = await freePort();
  const prompts: Array<{ windowId: number; prompt: CollabGuestPrompt }> = [];
  let interfaces = LOOPBACK_ONLY;
  let stateChanges = 0;
  let offset = 0;
  const controller = new CollabController({
    listInterfaces: () => interfaces,
    now: () => Date.now() + offset,
    logger: { info: () => {}, warn: () => {} },
    onStateChanged: () => void (stateChanges += 1),
    sendGuestPrompt: (windowId, prompt) => {
      prompts.push({ windowId, prompt });
      return true;
    },
    createCertificate: async () => cert,
  });
  t.after(() => controller.shutdown());
  const state = await controller.start(SHARING_WINDOW, { taskId: "task-1", title: "Fix the build", address: "127.0.0.1", port });
  assert.ok(state.session, state.error ?? "sharing did not start");
  const session = state.session;
  const api = (options: Omit<Parameters<typeof call>[0], "port" | "ca">) => call({ port, ca: cert.certificatePem, ...options });
  const join = async (code: string, name = "Sam") => api({ method: "POST", path: "/api/v1/join", body: { code, name } });
  const code = () => controller.getState(SHARING_WINDOW).session?.pairing?.code ?? "";
  return {
    controller,
    port,
    api,
    join,
    code,
    session,
    prompts,
    setInterfaces: (next: RemoteControlInterfaceOption[]) => void (interfaces = next),
    advance: (ms: number) => void (offset += ms),
    stateChanges: () => stateChanges,
  };
}

test("start: one shared task, an invitation, and ownership by the sharing window only", async (t) => {
  const { controller, session, port } = await setUp(t);
  assert.equal(session.url, `https://127.0.0.1:${port}/`);
  assert.match(session.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/u);
  assert.match(session.pairing?.code ?? "", /^[A-Z2-9]{4}-[A-Z2-9]{4}$/u);
  // Multi-guest (specs/collab-coediting-multi-guest-row1247.md): grants are per connected guest.
  assert.deepEqual(session.guests, [], "nobody has joined, so nobody can send prompts");
  assert.equal(controller.getState(SHARING_WINDOW).session?.ownedHere, true);
  assert.equal(controller.getState(OTHER_WINDOW).session?.ownedHere, false);
  const again = await controller.start(OTHER_WINDOW, { taskId: "task-2", title: "Other", address: "127.0.0.1", port: port + 1 });
  assert.equal(again.error, "Another task is being shared. Stop sharing it first.");
  // Wildcard and public addresses are refused before anything listens.
  await controller.stop();
  const wildcard = await controller.start(SHARING_WINDOW, { taskId: "task-1", title: "x", address: "0.0.0.0", port });
  assert.equal(wildcard.session, null);
  assert.match(wildcard.error ?? "", /every network interface/u);
});

test("pairing: wrong codes, a single-use code, lockout", async (t) => {
  const { join, code, api } = await setUp(t);
  const wrong = await join("AAAA-AAAA");
  assert.equal(wrong.status, 401);
  const joined = await join(code().toLowerCase());
  assert.equal(joined.status, 200);
  assert.match(String(joined.body.token), /^orv1\./u);
  assert.equal((joined.body.guest as { name: string }).name, "Sam");
  // The invitation is used up (single use): without a new host-issued code nobody else joins.
  // Multi-guest replaced the old 409 "taken": the spent code is refused as "no invitation" (410).
  const second = await join("AAAA-AAAA", "Eve");
  assert.equal(second.status, 410);
  assert.equal(code(), "", "the spent code is not shown again; the host presses New code");
  const view = await api({ path: "/api/v1/view", token: String(joined.body.token) });
  assert.equal(view.status, 200);
  assert.equal(view.body.canPrompt, false);
  // Without a token nothing but the join route answers.
  assert.equal((await api({ path: "/api/v1/view" })).status, 401);
});

test("pairing lockout: five wrong codes from one address lock it out", async (t) => {
  const { join, code } = await setUp(t);
  for (let attempt = 0; attempt < 4; attempt += 1) assert.equal((await join("AAAA-AAAA")).status, 401);
  assert.equal((await join("AAAA-AAAA")).status, 429);
  assert.equal((await join(code())).status, 429, "the locked-out address cannot use the right code either");
});

test("boundaries: no route for approvals, stop, mode or model; strict bodies; prompts only when granted", async (t) => {
  const { join, code, api, controller, prompts, session } = await setUp(t);
  const joined = await join(code());
  const token = String(joined.body.token);
  const guestId = (joined.body.guest as { id: string }).id;
  controller.publishTask(SHARING_WINDOW, { sessionId: session.sessionId, view: settledTask });
  for (const path of ["approve", "deny", "answer", "stop", "mode", "model", "settings", "tasks", "tasks/task-1/actions", "reply"]) {
    const reply = await api({ method: "POST", path: `/api/v1/${path}`, token, body: { interactionId: "i", action: "approve" } });
    assert.equal(reply.status, 404, path);
  }
  const extra = await api({ method: "POST", path: "/api/v1/prompt", token, body: { text: "hi", mode: "yolo" } });
  assert.equal(extra.status, 400, "a body with an unexpected field is refused");
  const modelField = await api({ method: "POST", path: "/api/v1/comment", token, body: { text: "hi", model: "x" } });
  assert.equal(modelField.status, 400);

  const refused = await api({ method: "POST", path: "/api/v1/prompt", token, body: { text: "run the tests" } });
  assert.deepEqual(refused.body, { outcome: "refused", message: "The host has not allowed you to send prompts." });
  assert.equal(prompts.length, 0, "nothing reached the window");

  // Only the sharing window can grant, and only for the selected guest.
  await controller.setAllowPrompts(OTHER_WINDOW, guestId, true);
  assert.equal(controller.getState(SHARING_WINDOW).session?.guests[0]?.allowPrompts, false);
  await controller.setAllowPrompts(SHARING_WINDOW, guestId, true);
  const pending = api({ method: "POST", path: "/api/v1/prompt", token, body: { text: "run the tests" } });
  for (let tries = 0; prompts.length === 0 && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.windowId, SHARING_WINDOW);
  assert.equal(prompts[0]!.prompt.text, "run the tests");
  assert.equal(prompts[0]!.prompt.taskId, "task-1");
  assert.equal(prompts[0]!.prompt.guestId, guestId, "the window re-checks this guest's own grant");
  // Only the sharing window's answer counts.
  controller.resolvePrompt(OTHER_WINDOW, { actionId: prompts[0]!.prompt.actionId, outcome: "done" });
  controller.resolvePrompt(SHARING_WINDOW, { actionId: prompts[0]!.prompt.actionId, outcome: "done" });
  assert.deepEqual((await pending).body, { outcome: "done" });
  assert.equal(controller.getState(SHARING_WINDOW).session?.feed.at(-1)?.kind, "prompt");

  // A busy task takes no prompt, even with the grant.
  controller.publishTask(SHARING_WINDOW, { sessionId: session.sessionId, view: { ...settledTask, status: "running", acceptsPrompt: false } });
  const busy = await api({ method: "POST", path: "/api/v1/prompt", token, body: { text: "again" } });
  assert.equal(busy.body.outcome, "refused");
  // Withdrawing the grant refuses at once.
  controller.publishTask(SHARING_WINDOW, { sessionId: session.sessionId, view: settledTask });
  await controller.setAllowPrompts(SHARING_WINDOW, guestId, false);
  const withdrawn = await api({ method: "POST", path: "/api/v1/prompt", token, body: { text: "again" } });
  assert.equal(withdrawn.body.outcome, "refused");
  assert.equal(prompts.length, 1);
  // A projection from another window is ignored.
  controller.publishTask(OTHER_WINDOW, { sessionId: session.sessionId, view: { ...settledTask, title: "Spoofed" } });
  const view = await api({ path: "/api/v1/view", token });
  assert.equal((view.body.task as CollabTaskView).title, "Fix the build");
});

test("comments and suggestions reach the host's feed, rate limited", async (t) => {
  const { join, code, api, controller } = await setUp(t);
  const token = String((await join(code())).body.token);
  assert.equal((await api({ method: "POST", path: "/api/v1/comment", token, body: { text: "Looks good" } })).status, 200);
  assert.equal((await api({ method: "POST", path: "/api/v1/suggest", token, body: { text: "Add a test" } })).status, 200);
  const feed = controller.getState(SHARING_WINDOW).session?.feed ?? [];
  assert.deepEqual(feed.map((entry) => [entry.kind, entry.text, entry.guest]), [
    ["comment", "Looks good", "Sam"],
    ["suggestion", "Add a test", "Sam"],
  ]);
  assert.equal((await api({ method: "POST", path: "/api/v1/comment", token, body: { text: "x".repeat(2001) } })).status, 400);
  for (let index = 0; index < 28; index += 1) {
    assert.equal((await api({ method: "POST", path: "/api/v1/comment", token, body: { text: `n${index}` } })).status, 200);
  }
  assert.equal((await api({ method: "POST", path: "/api/v1/comment", token, body: { text: "too many" } })).status, 429);
});

test("revoke: the token stops working, an open long poll ends, and a new code works", async (t) => {
  const { join, code, api, controller, session } = await setUp(t);
  controller.publishTask(SHARING_WINDOW, { sessionId: session.sessionId, view: settledTask });
  const first = await join(code());
  const token = String(first.body.token);
  const current = await api({ path: "/api/v1/view", token });
  const waiting = api({ path: `/api/v1/view?after=${String(current.body.version)}`, token });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await controller.removeGuest();
  const ended = await waiting;
  assert.equal(ended.status, 401);
  assert.equal((await api({ path: "/api/v1/view", token })).status, 401);
  const state = controller.getState(SHARING_WINDOW);
  assert.equal(state.session?.guest, null);
  assert.deepEqual(state.session?.guests, [], "the removed guest and its grant are gone");
  const next = await join(code(), "Alex");
  assert.equal(next.status, 200);
  assert.notEqual(next.body.token, token);
});

test("stop, window close and quit end the session and close the listener", async (t) => {
  const { join, code, api, controller, port } = await setUp(t);
  const token = String((await join(code())).body.token);
  // A guest waiting on the view hears why the session ended.
  const current = await api({ path: "/api/v1/view", token });
  const waiting = api({ path: `/api/v1/view?after=${String(current.body.version)}`, token });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.forgetWindow(OTHER_WINDOW);
  assert.ok(controller.getState(SHARING_WINDOW).session, "another window closing changes nothing");
  controller.forgetWindow(SHARING_WINDOW);
  await controller.stop("unused");
  const ended = await waiting;
  assert.equal(ended.status, 200);
  assert.equal(ended.body.ended, "The window that shared the task closed.");
  const state = controller.getState(SHARING_WINDOW);
  assert.equal(state.session, null);
  assert.equal(state.endedReason, "The window that shared the task closed.");
  await assert.rejects(api({ path: "/api/v1/view", token }), /ECONNREFUSED/u);
  // A new session after quit starts from nothing: a new certificate would be made and no guest carries over.
  const restarted = await controller.start(SHARING_WINDOW, { taskId: "task-1", title: "Fix", address: "127.0.0.1", port });
  assert.equal(restarted.session?.guest, null);
  await controller.shutdown();
  assert.equal(controller.getState(SHARING_WINDOW).endedReason, "Orvlet quit.");
  await assert.rejects(call({ port, ca: (await testCertificate()).certificatePem, path: "/" }), /ECONNREFUSED/u);
});

test("the address going away ends sharing; the time limit ends it too", async (t) => {
  const { controller, setInterfaces } = await setUp(t);
  setInterfaces([]);
  await controller.tick();
  assert.equal(controller.getState(SHARING_WINDOW).endedReason, "The network address went away.");
  const second = await setUp(t);
  second.advance(8 * 60 * 60_000 - 1_000);
  await second.controller.tick();
  assert.ok(second.controller.getState(SHARING_WINDOW).session, "still shared just before 8 hours");
  second.advance(2_000);
  await second.controller.tick();
  assert.equal(second.controller.getState(SHARING_WINDOW).endedReason, "Sharing ended after 8 hours.");
});

test("an expired code is refused and a new code works", async (t) => {
  const { controller, join, code, advance } = await setUp(t);
  const old = code();
  advance(5 * 60_000 + 1_000);
  assert.equal((await join(old)).status, 410);
  await controller.renewCode();
  assert.notEqual(code(), "");
  assert.equal((await join(code())).status, 200);
});

test("transport: Host and Origin checks, no CORS, the page's policy", async (t) => {
  const { api } = await setUp(t);
  assert.equal((await api({ path: "/", headers: { host: "evil.example:1234" } })).status, 421);
  assert.equal((await api({ path: "/api/v1/view", headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await api({ path: "/api/v1/view", headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  const page = await api({ path: "/" });
  assert.equal(page.status, 200);
  assert.match(String(page.headers["content-security-policy"]), /default-src 'none'; script-src 'self'/u);
  assert.equal(page.headers["access-control-allow-origin"], undefined);
  const script = await api({ path: "/app.js" });
  assert.doesNotMatch(String(script.body.text), /innerHTML|approve|\/stop/u, "the guest page cannot approve or stop");
});

test("transport: a request target that is not a URL gets 400, not a hanging connection", async (t) => {
  const { port } = await setUp(t);
  const ca = (await testCertificate()).certificatePem;
  const status = await rawTlsRequest({ port, ca, target: "http://[/", host: `127.0.0.1:${port}` });
  assert.match(status, /^HTTP\/1\.1 400 /u);
});
