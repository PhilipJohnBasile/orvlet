// Run with: pnpm exec tsx --test tests/remote-control-phone-page.m16.test.ts
// Lane m16: the phone page is installable (manifest, icon, share target), its script parses, and a reply
// carrying the same clientRequestId is delivered to the window once (row 3160).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Script } from "node:vm";
import type { RemoteControlAction, RemoteControlState, RemoteControlWindowState } from "../packages/shared/src/index.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { REMOTE_CONTROL_ADVANCED_JS } from "../packages/desktop/src/main/remoteControl/remoteControlAdvancedScript.ts";
import { REMOTE_CONTROL_WEB_ASSETS } from "../packages/desktop/src/main/remoteControl/remoteControlWebAssets.ts";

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
  const windowStates: RemoteControlWindowState[] = [];
  let answer: (action: RemoteControlAction) => void = () => {};
  let controller: RemoteControlController;
  const relay = new RemoteControlRelay({
    now: Date.now,
    windowOrder: () => [1],
    sendWindowState: (_windowId, state) => {
      windowStates.push(state);
    },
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
    windowStates,
    setAnswer: (next: (action: RemoteControlAction) => void) => {
      answer = next;
    },
  };
}


test("the page serves an installable manifest, an icon and a script that parses", () => {
  const manifest = JSON.parse(REMOTE_CONTROL_WEB_ASSETS["/manifest.webmanifest"]!.body) as Record<string, unknown>;
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  assert.deepEqual(manifest.share_target, { action: "/", method: "GET", enctype: "application/x-www-form-urlencoded", params: { title: "title", text: "text", url: "url" } });
  assert.deepEqual((manifest.shortcuts as Array<{ url: string }>).map((item) => item.url), ["/#/new", "/#/tasks"]);
  assert.match(REMOTE_CONTROL_WEB_ASSETS["/icon.svg"]!.body, /^<svg /u);
  assert.match(REMOTE_CONTROL_WEB_ASSETS["/"]!.body, /rel="manifest"/u);
  const script = REMOTE_CONTROL_WEB_ASSETS["/app.js"]!.body;
  assert.doesNotThrow(() => new Script(script));
  // Row 3051: the only service worker keeps the page itself and never handles an API answer.
  const worker = REMOTE_CONTROL_WEB_ASSETS["/sw.js"]!.body;
  assert.doesNotThrow(() => new Script(worker));
  assert.match(worker, /const SHELL = \["\/", "\/app\.js", "\/app\.css", "\/manifest\.webmanifest", "\/icon\.svg"\]/u);
  assert.doesNotMatch(worker, /\/api\//u, "the worker never touches an API answer");
});

test("row 3221: the palette and shortcuts exist and New task is gated on the operate grant", () => {
  const script = REMOTE_CONTROL_WEB_ASSETS["/app.js"]!.body;
  assert.match(script, /id: "palette"/u);
  assert.match(script, /metaKey \|\| event\.ctrlKey/u, "Cmd/Ctrl+K opens the palette");
  assert.match(script, /hasGrant\("orchestration:operate"\)\) commands\.push\(\{ id: "new"/u, "New task needs the operate grant");
  assert.match(script, /event\.key === "\/"/u, "slash focuses search");
  assert.match(script, /copyTaskReference/u, "copy task reference command exists");
  assert.match(script, /cycleTask\(1\)/u, "task cycling exists");
  assert.match(script, /state\.grantScopes = session\.grant/u, "the palette reads the session grant");
  // Row 3221 with row 3218: files, terminal and review appear only when the workspace page and the scope are on.
  assert.match(script, /workspaceCommand\("files", "Files", "files", "filesystem:read"\)/u);
  assert.match(script, /workspaceCommand\("terminal", "Terminal", "terminal", "terminal:read"\)/u);
  assert.match(script, /workspaceCommand\("review", "Review", "review", "source-control:write"\)/u);
  assert.match(script, /phone\.pageAvailable\("workspace"\)/u, "the page must be registered and available");
  assert.match(REMOTE_CONTROL_ADVANCED_JS, /open: \(tab\) => wsOpen\(tab\)/u, "a palette command opens the requested tab");
});

test("listener: a repeated clientRequestId is delivered to the window once", async (t) => {
  const env = await setUp(t);
  env.setAnswer((action) => {
    env.relay.resolveAction(1, { actionId: action.actionId, outcome: "done" });
  });
  const reply = (id?: string) =>
    call({ port: env.port, ca: env.ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token: env.token, body: { action: "reply", text: "hello", ...(id ? { clientRequestId: id } : {}) } });
  assert.equal((await call({ port: env.port, ca: env.ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token: env.token, body: { action: "reply", text: "x", clientRequestId: "bad id" } })).status, 400);
  assert.equal((await call({ port: env.port, ca: env.ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token: env.token, body: { action: "stop", clientRequestId: "abcdefgh12345678" } })).status, 400);
  const first = await reply("req-0123456789ab");
  const second = await reply("req-0123456789ab");
  assert.equal(first.status, 200);
  assert.deepEqual(second.body, first.body, "a repeat gets the first answer");
  assert.equal(env.sentActions.length, 1, "the window received the reply once");
  await reply("req-other0123456");
  assert.equal(env.sentActions.length, 2, "a different id is a different reply");
});

test("listener: provider limits are served read-only, refresh asks the windows, and no credential detail is carried", async (t) => {
  const env = await setUp(t);
  const get = (path: string) => call({ port: env.port, ca: env.ca, path, token: env.token });
  assert.deepEqual((await get("/api/v1/limits")).body.providers, []);
  const refreshing = get("/api/v1/limits?refresh=1");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(env.windowStates.some((state) => (state.limitsRefresh ?? 0) >= 1), "the window was asked to re-read the limits");
  env.relay.publishTasks(1, [{ taskId: "task-1", title: "A running task", project: "orvlet", remote: false, status: "running", since: 1 }], {
    startTargets: [],
    models: [],
    limits: [
      { provider: "openai", observedAt: "2026-11-05T01:00:00.000Z", windows: [{ name: "requests", limit: 500, remaining: 487, resetAt: "2026-11-05T01:06:00.000Z" }] },
    ],
  });
  const answer = await refreshing;
  assert.equal(answer.status, 200);
  assert.deepEqual((answer.body.providers as Array<{ provider: string }>).map((item) => item.provider), ["openai"]);
  assert.doesNotMatch(JSON.stringify(answer.body), /credential|apiKey|secret/iu);
  assert.equal((await call({ port: env.port, ca: env.ca, path: "/api/v1/limits" })).status, 401, "a device that is not paired gets nothing");
  assert.equal((await call({ port: env.port, ca: env.ca, method: "POST", path: "/api/v1/limits", token: env.token, body: {} })).status, 404, "there is no write route");
});
