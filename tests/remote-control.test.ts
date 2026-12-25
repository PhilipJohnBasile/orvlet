// Run with: pnpm exec tsx --test tests/remote-control.test.ts
// specs/remote-control.md: addresses, request checks, pairing, device tokens, rate limits, and the
// HTTPS listener end to end with a pinned client (authorization, no CORS, revoke, disable).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { checkServerIdentity } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type {
  RemoteControlAction,
  RemoteControlStart,
  RemoteControlState,
  RemoteControlTaskDetailReport,
  RemoteControlWindowState,
} from "../packages/shared/src/index.ts";
import {
  LOCKOUT_MS,
  PAIRING_MAX_FAILURES_TOTAL,
  PAIRING_TTL_MS,
  RemoteControlPairing,
  RemoteControlRateLimiter,
  REQUEST_BURST,
  hashDeviceToken,
  issueDeviceToken,
  normalizePairingCode,
  verifyDeviceToken,
} from "../packages/desktop/src/main/remoteControl/remoteControlAuth.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { START_LIMIT } from "../packages/desktop/src/main/remoteControl/remoteControlStartTasks.ts";
import {
  checkRemoteControlRequestHeaders,
  classifyRemoteAddress,
  listRemoteControlInterfaces,
  resolveRemoteControlListenAddress,
} from "../packages/desktop/src/main/remoteControl/remoteControlNetwork.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { rawTlsRequest } from "./raw-tls-request.ts";

test("addresses: wildcards and public addresses are never allowed", () => {
  assert.equal(classifyRemoteAddress("0.0.0.0"), "wildcard");
  assert.equal(classifyRemoteAddress("::"), "wildcard");
  assert.equal(classifyRemoteAddress("8.8.8.8"), "public");
  assert.equal(classifyRemoteAddress("2001:4860::8888"), "public");
  assert.equal(classifyRemoteAddress("192.168.1.20"), "lan");
  assert.equal(classifyRemoteAddress("10.0.0.5"), "lan");
  assert.equal(classifyRemoteAddress("172.20.1.1"), "lan");
  assert.equal(classifyRemoteAddress("172.32.1.1"), "public");
  assert.equal(classifyRemoteAddress("fd12:3456::1"), "lan");
  assert.equal(classifyRemoteAddress("100.101.102.103"), "tailscale");
  assert.equal(classifyRemoteAddress("fd7a:115c:a1e0::1"), "tailscale");
  assert.equal(classifyRemoteAddress("127.0.0.1"), "loopback");
  assert.equal(classifyRemoteAddress("::1"), "loopback");
  assert.equal(classifyRemoteAddress("fe80::1"), "invalid");
  assert.equal(classifyRemoteAddress("example.com"), "invalid");

  const interfaces = listRemoteControlInterfaces({
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }, { address: "::1", family: "IPv6", internal: true }],
    en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }, { address: "fe80::1", family: "IPv6", internal: false }],
    en1: [{ address: "203.0.113.9", family: "IPv4", internal: false }],
    utun4: [{ address: "100.64.0.7", family: "IPv4", internal: false }],
  });
  assert.deepEqual(
    interfaces.map((option) => `${option.kind}:${option.address}`),
    ["lan:192.168.1.20", "tailscale:100.64.0.7", "loopback:127.0.0.1", "loopback:::1"],
  );
  assert.equal(resolveRemoteControlListenAddress("0.0.0.0", interfaces).ok, false);
  assert.equal(resolveRemoteControlListenAddress("203.0.113.9", interfaces).ok, false);
  assert.equal(resolveRemoteControlListenAddress("10.9.9.9", interfaces).ok, false, "not an address of this Mac");
  assert.equal(resolveRemoteControlListenAddress(null, interfaces).ok, false, "never picked silently");
  assert.deepEqual(resolveRemoteControlListenAddress("100.64.0.7", interfaces), { ok: true, address: "100.64.0.7", kind: "tailscale" });
});

test("request checks: exact Host, same https Origin, same-origin fetches only", () => {
  const expectedHost = "192.168.1.20:47831";
  const check = (host: string | undefined, origin?: string, secFetchSite?: string) =>
    checkRemoteControlRequestHeaders({ expectedHost, host, origin, secFetchSite });
  assert.deepEqual(check("192.168.1.20:47831"), { ok: true });
  assert.deepEqual(check("192.168.1.20:47831", "https://192.168.1.20:47831", "same-origin"), { ok: true });
  assert.deepEqual(check("192.168.1.20:47831", undefined, "none"), { ok: true });
  // DNS rebinding: a name that resolves to this Mac is not this listener's host.
  assert.deepEqual(check("evil.example:47831"), { ok: false, status: 421 });
  assert.deepEqual(check(undefined), { ok: false, status: 421 });
  assert.deepEqual(check("192.168.1.20:47831", "https://evil.example"), { ok: false, status: 403 });
  assert.deepEqual(check("192.168.1.20:47831", "http://192.168.1.20:47831"), { ok: false, status: 403 });
  assert.deepEqual(check("192.168.1.20:47831", "null"), { ok: false, status: 403 });
  assert.deepEqual(check("192.168.1.20:47831", undefined, "cross-site"), { ok: false, status: 403 });
  assert.deepEqual(check("192.168.1.20:47831", undefined, "same-site"), { ok: false, status: 403 });

  // Safari on iOS loads the page from its certificate warning ("Visit Website") as a cross-site
  // top-level navigation (observed on the iOS 27 simulator, row 794): only that is allowed.
  const navigation = (overrides: Partial<Parameters<typeof checkRemoteControlRequestHeaders>[0]> = {}) =>
    checkRemoteControlRequestHeaders({
      expectedHost,
      host: "192.168.1.20:47831",
      origin: undefined,
      secFetchSite: "cross-site",
      method: "GET",
      path: "/",
      secFetchMode: "navigate",
      secFetchDest: "document",
      ...overrides,
    });
  assert.deepEqual(navigation(), { ok: true });
  assert.deepEqual(navigation({ secFetchSite: "same-site" }), { ok: true });
  assert.deepEqual(navigation({ path: "/app.js" }), { ok: true }, "any page path; unknown paths are 404 later");
  assert.deepEqual(navigation({ path: "/api/v1/session" }), { ok: false, status: 403 }, "never the API");
  assert.deepEqual(navigation({ path: "/API/v1/session" }), { ok: false, status: 403 });
  assert.deepEqual(navigation({ path: "/api" }), { ok: false, status: 403 });
  assert.deepEqual(navigation({ path: "https://192.168.1.20:47831/" }), { ok: false, status: 403 }, "absolute-form targets are not page paths");
  assert.deepEqual(navigation({ method: "POST" }), { ok: false, status: 403 });
  assert.deepEqual(navigation({ secFetchMode: "cors" }), { ok: false, status: 403 });
  assert.deepEqual(navigation({ secFetchMode: "no-cors" }), { ok: false, status: 403 });
  assert.deepEqual(navigation({ secFetchDest: "iframe" }), { ok: false, status: 403 }, "a frame is not a top-level navigation");
  assert.deepEqual(navigation({ secFetchDest: "empty" }), { ok: false, status: 403 });
  assert.deepEqual(navigation({ origin: "https://evil.example" }), { ok: false, status: 403 });
  assert.deepEqual(navigation({ origin: "null" }), { ok: false, status: 403 });
  assert.deepEqual(navigation({ host: "evil.example:47831" }), { ok: false, status: 421 });
});

test("pairing: single use, expiry, per-source lockout and a total limit", () => {
  const pairing = new RemoteControlPairing(() => "ABCDEFGH");
  assert.deepEqual(pairing.attempt("ABCDEFGH", "10.0.0.2", 0), { ok: false, reason: "noSession" });
  pairing.start(0);
  assert.equal(normalizePairingCode("abcd-efgh"), "ABCDEFGH");
  assert.deepEqual(pairing.attempt("abcd efgh", "10.0.0.2", 1_000), { ok: true });
  assert.deepEqual(pairing.attempt("ABCDEFGH", "10.0.0.3", 1_001), { ok: false, reason: "noSession" }, "single use");

  pairing.start(0);
  assert.deepEqual(pairing.attempt("ABCDEFGH", "10.0.0.2", PAIRING_TTL_MS + 1), { ok: false, reason: "expired" });

  pairing.start(0);
  for (let i = 0; i < 4; i += 1) assert.deepEqual(pairing.attempt("WRONG", "10.0.0.9", 10), { ok: false, reason: "wrong" });
  assert.deepEqual(pairing.attempt("WRONG", "10.0.0.9", 10), { ok: false, reason: "locked" });
  assert.deepEqual(pairing.attempt("ABCDEFGH", "10.0.0.9", 20), { ok: false, reason: "locked" }, "even the right code");
  // Another device on the network is not locked out by the first one.
  assert.deepEqual(pairing.attempt("ABCDEFGH", "10.0.0.2", 20), { ok: true });
  pairing.start(LOCKOUT_MS);
  assert.deepEqual(pairing.attempt("ABCDEFGH", "10.0.0.9", LOCKOUT_MS + 30), { ok: true }, "lockout ends");

  pairing.start(0);
  let last;
  for (let i = 0; i < PAIRING_MAX_FAILURES_TOTAL; i += 1) last = pairing.attempt("WRONG", `10.1.0.${i}`, 10);
  assert.deepEqual(last, { ok: false, reason: "exhausted" });
  assert.equal(pairing.current(11), null);
  assert.match(pairing.endedReason ?? "", /too many wrong codes/u);
});

test("device tokens: only the hash is kept, compared per device, revocation by removal", () => {
  const issued = issueDeviceToken();
  assert.match(issued.token, /^orv1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/u);
  assert.equal(issued.tokenHash, hashDeviceToken(issued.token));
  const devices = [{ id: issued.deviceId, tokenHash: issued.tokenHash, name: "iPhone" }];
  assert.equal(verifyDeviceToken(`Bearer ${issued.token}`, devices)?.name, "iPhone");
  assert.equal(verifyDeviceToken(issued.token, devices), null, "Bearer scheme required");
  const [prefix, id] = issued.token.split(".");
  assert.equal(verifyDeviceToken(`Bearer ${prefix}.${id}.${"A".repeat(43)}`, devices), null);
  assert.equal(verifyDeviceToken("Bearer nonsense", devices), null);
  assert.equal(verifyDeviceToken(undefined, devices), null);
  assert.equal(verifyDeviceToken(`Bearer ${issued.token}`, []), null, "revoked");
});

test("rate limits: a burst per source, and a lockout after failed authentications", () => {
  const limiter = new RemoteControlRateLimiter();
  let allowed = 0;
  for (let i = 0; i < REQUEST_BURST + 10; i += 1) if (limiter.allowRequest("a", 0)) allowed += 1;
  assert.equal(allowed, REQUEST_BURST);
  assert.equal(limiter.allowRequest("b", 0), true, "other sources are unaffected");
  assert.equal(limiter.allowRequest("a", 1_000), true, "refills over time");
  for (let i = 0; i < 10; i += 1) limiter.recordAuthFailure("c", 0);
  assert.equal(limiter.isAuthLocked("c", 1), true);
  assert.equal(limiter.isAuthLocked("d", 1), false);
  assert.equal(limiter.isAuthLocked("c", LOCKOUT_MS + 2), false);
});

// ── End to end ──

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
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

function call(
  options: { port: number; ca: string; method?: string; path: string; token?: string; body?: unknown; headers?: Record<string, string> },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        ca: options.ca,
        // Pinned: the certificate must be this listener's and cover 127.0.0.1, whatever Host says.
        checkServerIdentity: (_host, certificate) => checkServerIdentity("127.0.0.1", certificate),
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

async function setUp(t: TestContext, options: {
  encryption?: typeof fakeEncryption;
  encryptionAvailable?: () => Promise<boolean>;
  initialFile?: string;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-remote-control-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const port = await freePort();
  const filePath = join(home, "remote-control.json");
  const sentActions: RemoteControlAction[] = [];
  let answer: (action: RemoteControlAction) => void = () => {};
  const sentStarts: RemoteControlStart[] = [];
  let answerStart: (start: RemoteControlStart) => void = () => {};
  const states: RemoteControlState[] = [];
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
    sendStart: (_windowId, start) => {
      sentStarts.push(start);
      queueMicrotask(() => answerStart(start));
      return true;
    },
    sentMessages: () => controller.sentMessages(),
  });
  if (options.initialFile !== undefined) await writeFile(filePath, options.initialFile);
  controller = new RemoteControlController({
    store: new RemoteControlStore(filePath, options.encryption ?? fakeEncryption),
    relay,
    listInterfaces: () => [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: options.encryptionAvailable ?? (async () => true),
    onStateChanged: (state) => states.push(state),
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
  });
  await controller.initialize();
  t.after(() => controller.shutdown());
  return {
    controller,
    relay,
    port,
    filePath,
    sentActions,
    states,
    setAnswer: (next: (action: RemoteControlAction) => void) => {
      answer = next;
    },
    sentStarts,
    setStartAnswer: (next: (start: RemoteControlStart) => void) => {
      answerStart = next;
    },
  };
}

test("listener: pairing, authorization per action, no CORS, revoke and disable", async (t) => {
  const env = await setUp(t);
  const { controller, relay, port } = env;
  let state = await controller.configure({ enabled: false, address: "0.0.0.0", port });
  assert.equal(state.running, false);
  state = await controller.configure({ enabled: true, address: "0.0.0.0", port });
  assert.equal(state.running, false, "wildcard refused");
  assert.match(state.error ?? "", /every network interface/u);
  state = await controller.configure({ enabled: true, address: "127.0.0.1", port });
  assert.equal(state.running, true);
  assert.equal(state.url, `https://127.0.0.1:${port}/`);
  const stored = JSON.parse(await readFile(env.filePath, "utf8")) as { certificatePem: string; sealed: string };
  const ca = stored.certificatePem;
  assert.equal(stored.sealed.startsWith("sealed:"), true, "the private key and devices are sealed");
  assert.equal(JSON.stringify(stored).includes("PRIVATE KEY"), false);

  // The page and its assets: strict policy, no CORS.
  const page = await call({ port, ca, path: "/" });
  assert.equal(page.status, 200);
  assert.match(String(page.headers["content-security-policy"]), /script-src 'self'/u);
  assert.equal(page.headers["access-control-allow-origin"], undefined);
  assert.equal((await call({ port, ca, method: "OPTIONS", path: "/api/v1/tasks" })).status, 401);
  assert.equal((await call({ port, ca, path: "/api/v1/session", headers: { host: `evil.example:${port}` } })).status, 421);
  assert.equal((await call({ port, ca, path: "/", headers: { origin: "https://evil.example" } })).status, 403);
  // Accepting Safari's certificate warning loads the page as a cross-site navigation: the page is
  // served, the API is not.
  const warningNavigation = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  const fromWarning = await call({ port, ca, path: "/", headers: warningNavigation });
  assert.equal(fromWarning.status, 200);
  assert.match(String(fromWarning.headers["content-security-policy"]), /frame-ancestors 'none'/u);
  assert.equal(fromWarning.headers["x-frame-options"], "DENY");
  assert.equal((await call({ port, ca, path: "/api/v1/session", headers: warningNavigation })).status, 403);
  assert.equal((await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: "AAAAAAAA" }, headers: warningNavigation })).status, 403);
  assert.equal((await call({ port, ca, path: "/", headers: { ...warningNavigation, "sec-fetch-dest": "iframe" } })).status, 403);

  // Pairing needs an open session and the right code.
  assert.equal((await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: "AAAAAAAA" } })).status, 410);
  state = await controller.startPairing();
  assert.ok(state.pairing);
  assert.match(state.pairing.qrText, new RegExp(`^https://127\\.0\\.0\\.1:${port}/#fp=[0-9A-F:]{95}$`, "u"));
  assert.equal(state.pairing.qrText.includes(state.pairing.code.replace("-", "")), false, "the code is not in the QR code");
  assert.equal((await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: "WRONGCOD" } })).status, 401);
  assert.equal(
    (await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: state.pairing.code }, headers: { "content-type": "text/plain" } })).status,
    415,
  );
  const paired = await call({
    port,
    ca,
    method: "POST",
    path: "/api/v1/pair",
    body: { code: state.pairing.code.toLowerCase(), deviceName: "Test\u0007 phone" },
    headers: { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" },
  });
  assert.equal(paired.status, 200);
  const token = String(paired.body.token);
  assert.deepEqual((paired.body.device as { name: string }).name, "Test phone");
  assert.equal(controller.getState().pairing, null, "single use");
  const file = await readFile(env.filePath, "utf8");
  assert.equal(file.includes(token), false, "the token is never stored");
  assert.equal(Buffer.from(JSON.parse(file).sealed.slice(7), "base64").toString().includes(hashDeviceToken(token)), true);

  // No credential in URLs: a token in the query is ignored.
  assert.equal((await call({ port, ca, path: `/api/v1/session?token=${encodeURIComponent(token)}` })).status, 401);
  const session = await call({ port, ca, path: "/api/v1/session", token });
  assert.equal(session.status, 200);
  assert.equal(session.headers["cache-control"], "no-store");

  // Tasks come only from what a window reported.
  relay.publishTasks(1, [
    { taskId: "task-1", title: "Fix the build", project: "orvlet", remote: false, status: "approval", since: 1 },
  ]);
  const tasks = await call({ port, ca, path: "/api/v1/tasks", token });
  assert.equal((tasks.body.tasks as unknown[]).length, 1);
  const version = Number(tasks.body.version);
  const waiting = call({ port, ca, path: `/api/v1/tasks?after=${version}`, token });
  relay.publishTasks(1, [
    { taskId: "task-1", title: "Fix the build", project: "orvlet", remote: false, status: "running", since: 2 },
  ]);
  const changed = await waiting;
  assert.equal((changed.body.tasks as Array<{ status: string }>)[0]?.status, "running", "long poll wakes on change");

  // A watched task: loading until the window reports it.
  const detail = await call({ port, ca, path: "/api/v1/tasks/task-1", token });
  assert.equal(detail.body.state, "loading");
  assert.equal((await call({ port, ca, path: "/api/v1/tasks/unknown", token })).status, 404);

  // Actions: validated shape, relayed to the owning window, result returned.
  assert.equal((await call({ port, ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token, body: { action: "approve" } })).status, 400);
  assert.equal(
    (await call({ port, ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token, body: { action: "stop", text: "x" } })).status,
    400,
  );
  assert.equal(
    (await call({ port, ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token, body: { action: "grantFullAccess" } })).status,
    400,
    "only read, approve once, deny, answer, reply and stop exist",
  );
  env.setAnswer((action) => relay.resolveAction(1, { actionId: action.actionId, outcome: "done", commandId: "command-1" }));
  const replied = await call({ port, ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token, body: { action: "reply", text: "Please continue" } });
  assert.deepEqual(replied.body, { outcome: "done" });
  const relayed = env.sentActions.at(-1)!;
  assert.deepEqual(relayed.request, { action: "reply", text: "Please continue" });
  assert.equal(relayed.device.name, "Test phone");
  assert.deepEqual(controller.sentMessages(), [{ commandId: "command-1", device: "Test phone" }]);
  env.setAnswer((action) => relay.resolveAction(2, { actionId: action.actionId, outcome: "done" }));
  env.setAnswer((action) => {
    relay.resolveAction(2, { actionId: action.actionId, outcome: "done" }); // another window: ignored
    relay.resolveAction(1, { actionId: action.actionId, outcome: "refused", message: "Approve on your Mac." });
  });
  const refused = await call({ port, ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token, body: { action: "approve", interactionId: "i-1" } });
  assert.deepEqual(refused.body, { outcome: "refused", message: "Approve on your Mac." });
  const unknown = await call({ port, ca, method: "POST", path: "/api/v1/tasks/nope/actions", token, body: { action: "stop" } });
  assert.equal(unknown.body.outcome, "failed");
  const activity = controller.getState().activity;
  assert.deepEqual(activity.slice(0, 3).map((entry) => `${entry.action}:${entry.outcome}`), ["stop:failed", "approve:refused", "reply:done"]);
  assert.equal(activity[1]?.taskTitle, "Fix the build");
  assert.equal(activity.some((entry) => JSON.stringify(entry).includes("Please continue")), false, "message text is not recorded");

  // Body limit.
  const big = await call({ port, ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token, body: { action: "reply", text: "x".repeat(20_000) } });
  assert.equal(big.status, 413);

  // Revoke: a pending long poll ends and the token stops working.
  const current = await call({ port, ca, path: "/api/v1/tasks", token });
  const pending = call({ port, ca, path: `/api/v1/tasks?after=${String(current.body.version)}`, token });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const deviceId = (paired.body.device as { id: string }).id;
  await controller.revokeDevice(deviceId);
  assert.equal((await pending).status, 401);
  assert.equal((await call({ port, ca, path: "/api/v1/session", token })).status, 401);

  // Disable: the listener and every connection close.
  await controller.startPairing();
  const second = await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: controller.getState().pairing!.code } });
  const token2 = String(second.body.token);
  const current2 = await call({ port, ca, path: "/api/v1/tasks", token: token2 });
  const pending2 = call({ port, ca, path: `/api/v1/tasks?after=${String(current2.body.version)}`, token: token2 }).catch((error: unknown) => error);
  await new Promise((resolve) => setTimeout(resolve, 100));
  state = await controller.configure({ enabled: false, address: "127.0.0.1", port });
  assert.equal(state.running, false);
  const ended = await pending2;
  // The pending request ends at once: its connection is dropped or it is refused.
  assert.ok(ended instanceof Error || (ended as Reply).status === 401, String(ended));
  await assert.rejects(call({ port, ca, path: "/api/v1/session", token: token2 }), /ECONNREFUSED/u);
  assert.equal(relay.isActive(), false);
  assert.equal(state.devices.length, 1, "devices stay paired while off");
});

test("listener: a device revoked while its action body is still arriving cannot act", async (t) => {
  const env = await setUp(t);
  const { controller, relay, port } = env;
  await controller.configure({ enabled: true, address: "127.0.0.1", port });
  const ca = (JSON.parse(await readFile(env.filePath, "utf8")) as { certificatePem: string }).certificatePem;
  const state = await controller.startPairing();
  const paired = await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: state.pairing!.code } });
  const token = String(paired.body.token);
  const deviceId = (paired.body.device as { id: string }).id;
  relay.publishTasks(1, [{ taskId: "task-1", title: "T", project: "p", remote: false, status: "running", since: 1 }]);
  env.setAnswer((action) => relay.resolveAction(1, { actionId: action.actionId, outcome: "done" }));

  const payload = JSON.stringify({ action: "stop" });
  const reply = new Promise<number>((resolve, reject) => {
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/api/v1/tasks/task-1/actions",
        ca,
        checkServerIdentity: (_host, certificate) => checkServerIdentity("127.0.0.1", certificate),
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        },
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode ?? 0));
      },
    );
    request.on("error", reject);
    request.write(payload.slice(0, 5));
    // The device is revoked on the Mac before the rest of the body arrives.
    setTimeout(() => {
      void controller.revokeDevice(deviceId).then(() => request.end(payload.slice(5)));
    }, 100);
  });
  assert.equal(await reply, 401);
  assert.equal(env.sentActions.length, 0, "no action reaches a window for a revoked device");
});

// ── Starting tasks from a paired device (specs/remote-control.md) ──

async function pairedClient(t: TestContext) {
  const env = await setUp(t);
  const { controller, port } = env;
  await controller.configure({ enabled: true, address: "127.0.0.1", port });
  const ca = (JSON.parse(await readFile(env.filePath, "utf8")) as { certificatePem: string }).certificatePem;
  const state = await controller.startPairing();
  const paired = await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: state.pairing!.code, deviceName: "Phone" } });
  return { ...env, ca, token: String(paired.body.token), deviceId: (paired.body.device as { id: string }).id };
}

const LOCAL = { workspace: "/Users/me/app", remote: false, name: "app" };
const REMOTE = { workspace: "remote:ssh:box:22:me:/Users/me/app", remote: true, name: "app (box)" };
const MODEL = { provider: "local-llm", providerName: "Local", model: "qwen" };

test("start: the allowlist is empty by default and only takes projects by identity rules", async (t) => {
  const env = await pairedClient(t);
  const { controller } = env;
  assert.deepEqual(controller.getState().startProjects, [], "the default is none");
  await assert.rejects(controller.setStartProjects([{ workspace: "/Users/me/app", remote: true, name: "x" }]), /workspace identity/u);
  await assert.rejects(controller.setStartProjects([{ workspace: REMOTE.workspace, remote: false, name: "x" }]), /remote workspace identity/u);
  await assert.rejects(controller.setStartProjects([{ workspace: "relative/path", remote: false, name: "x" }]), /absolute/u);
  await assert.rejects(controller.setStartProjects([{ workspace: "/a", remote: false, name: "x", mode: "yolo" }]), /not valid/u);
  assert.deepEqual(controller.getState().startProjects, [], "an invalid list changes nothing");

  let state = await controller.setStartProjects([LOCAL, REMOTE]);
  assert.equal(state.startProjects.length, 2);
  const localId = state.startProjects[0]!.id;
  state = await controller.setStartProjects([REMOTE, LOCAL, { ...LOCAL, name: "dup" }]);
  assert.equal(state.startProjects.length, 2, "duplicates collapse");
  assert.equal(state.startProjects.find((entry) => !entry.remote)?.id, localId, "ids are kept");
  const file = await readFile(env.filePath, "utf8");
  assert.equal(file.includes("/Users/me/app"), false, "the allowlist is sealed");
  const reloaded = await new RemoteControlStore(env.filePath, fakeEncryption).load();
  assert.equal(reloaded.kind === "loaded" && reloaded.data.sealed.startProjects.length, 2, "kept across restarts");
});

test("start: an older file without an allowlist reads as none", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-remote-control-old-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const filePath = join(home, "remote-control.json");
  const sealed = await fakeEncryption.encrypt(JSON.stringify({ privateKeyPem: null, devices: [], activity: [] }));
  await writeFile(
    filePath,
    JSON.stringify({ version: 1, config: { enabled: false, address: null, port: 47831 }, certificatePem: null, sealed }),
  );
  const loaded = await new RemoteControlStore(filePath, fakeEncryption).load();
  assert.equal(loaded.kind, "loaded");
  assert.deepEqual(loaded.kind === "loaded" ? loaded.data.sealed.startProjects : null, []);
});

test("start: options list only allowed projects a window has open; never paths", async (t) => {
  const env = await pairedClient(t);
  const { controller, relay, port, ca, token } = env;
  await controller.setStartProjects([LOCAL, REMOTE]);
  let options = await call({ port, ca, path: "/api/v1/start-options", token });
  assert.deepEqual(options.body, { projects: [], models: [], mode: "ask" }, "nothing open yet");

  // A remote project whose path equals the local entry's path does not match it.
  relay.publishTasks(1, [], { startTargets: [{ workspace: "/Users/me/app", remote: true }], models: [MODEL] });
  options = await call({ port, ca, path: "/api/v1/start-options", token });
  assert.deepEqual(options.body.projects, [], "a path never matches across local and remote");

  relay.publishTasks(1, [], { startTargets: [{ workspace: REMOTE.workspace, remote: true }], models: [MODEL] });
  options = await call({ port, ca, path: "/api/v1/start-options", token });
  const projects = options.body.projects as Array<{ id: string; name: string; remote: boolean }>;
  assert.deepEqual(projects.map((project) => [project.name, project.remote]), [["app (box)", true]]);
  assert.equal(JSON.stringify(options.body).includes("remote:ssh"), false, "no identity reaches the device");
  assert.equal(JSON.stringify(options.body).includes("/Users/me"), false, "no path reaches the device");
  assert.deepEqual(options.body.models, [{ provider: "local-llm", model: "qwen", label: "qwen (Local)" }]);
});

test("start: mode cap, allowlist, model check, relay, audit entry without the prompt", async (t) => {
  const env = await pairedClient(t);
  const { controller, relay, port, ca, token } = env;
  const state = await controller.setStartProjects([LOCAL]);
  const projectId = state.startProjects[0]!.id;
  const start = (body: unknown) => call({ port, ca, method: "POST", path: "/api/v1/tasks", token, body });

  // No mode can be asked for.
  assert.equal((await start({ projectId, prompt: "Fix it", mode: "yolo" })).status, 400);
  assert.equal((await start({ projectId, prompt: "Fix it", planEnabled: true })).status, 400);
  assert.equal((await start({ projectId, prompt: "   " })).status, 400);
  assert.equal((await start({ projectId, prompt: "x".repeat(4_001) })).status, 400);

  assert.deepEqual((await start({ projectId: "not-allowed", prompt: "Fix it" })).body, {
    outcome: "refused",
    message: "This project does not allow new tasks from paired devices.",
  });
  assert.deepEqual((await start({ projectId, prompt: "Fix it" })).body, {
    outcome: "refused",
    message: "Open this project on your Mac first.",
  });

  relay.publishTasks(1, [], { startTargets: [{ workspace: LOCAL.workspace, remote: false }], models: [MODEL] });
  assert.deepEqual((await start({ projectId, prompt: "Fix it", model: { provider: "cloud", model: "big" } })).body, {
    outcome: "refused",
    message: "That model is not available on your Mac.",
  });
  assert.equal(env.sentStarts.length, 0, "nothing refused reaches a window");

  env.setStartAnswer((relayed) =>
    relay.resolveStart(1, { startId: relayed.startId, outcome: "done", taskId: "task-new", commandId: "cmd-start" }),
  );
  const done = await start({ projectId, prompt: "  Secret prompt text  ", model: { provider: "local-llm", model: "qwen" } });
  assert.deepEqual(done.body, { outcome: "done", taskId: "task-new" });
  const relayed = env.sentStarts.at(-1)!;
  assert.deepEqual(
    { workspace: relayed.workspace, remote: relayed.remote, prompt: relayed.prompt, model: relayed.model, device: relayed.device.name },
    { workspace: LOCAL.workspace, remote: false, prompt: "Secret prompt text", model: { provider: "local-llm", model: "qwen" }, device: "Phone" },
  );
  assert.equal("mode" in relayed, false, "Main never relays a mode");

  const activity = controller.getState().activity;
  assert.deepEqual(activity.slice(0, 4).map((entry) => `${entry.action}:${entry.outcome}`), [
    "start:done",
    "start:refused",
    "start:refused",
    "start:refused",
  ]);
  assert.equal(activity[0]?.taskTitle, "app");
  assert.equal(JSON.stringify(activity).includes("Secret prompt"), false, "the prompt is never recorded");
  assert.deepEqual(controller.sentMessages().find((entry) => entry.commandId === "cmd-start"), {
    commandId: "cmd-start",
    device: "Phone",
    started: true,
  });

  // A window answering for another window's start is ignored; the owner's refusal passes through.
  env.setStartAnswer((next) => {
    relay.resolveStart(2, { startId: next.startId, outcome: "done", taskId: "wrong" });
    relay.resolveStart(1, { startId: next.startId, outcome: "refused", message: "Open this project on your Mac first." });
  });
  assert.equal((await start({ projectId, prompt: "Again" })).body.outcome, "refused");
});

test("start: per-device rate limits", async (t) => {
  const env = await pairedClient(t);
  const { controller, relay, port, ca, token } = env;
  const state = await controller.setStartProjects([LOCAL]);
  const projectId = state.startProjects[0]!.id;
  relay.publishTasks(1, [], { startTargets: [{ workspace: LOCAL.workspace, remote: false }], models: [] });
  const start = () => call({ port, ca, method: "POST", path: "/api/v1/tasks", token, body: { projectId, prompt: "Go" } });

  // One at a time: hold the first start open.
  let release: () => void = () => {};
  env.setStartAnswer((relayed) => {
    release = () => relay.resolveStart(1, { startId: relayed.startId, outcome: "done", taskId: "t-first" });
  });
  const first = start();
  while (env.sentStarts.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await start();
  assert.equal(second.status, 429);
  assert.match(String(second.body.error), /still in progress/u);
  release();
  assert.equal((await first).body.outcome, "done");

  env.setStartAnswer((relayed) => relay.resolveStart(1, { startId: relayed.startId, outcome: "done", taskId: "t" }));
  for (let i = 1; i < START_LIMIT; i += 1) assert.equal((await start()).body.outcome, "done");
  const limited = await start();
  assert.equal(limited.status, 429);
  assert.match(String(limited.body.error), /Too many tasks/u);
  assert.equal(env.sentStarts.length, START_LIMIT);
  assert.equal(
    controller.getState().activity.filter((entry) => entry.action === "start").length,
    START_LIMIT,
    "rate-limited starts are only logged",
  );
});

test("start: a revoked device cannot start tasks", async (t) => {
  const env = await pairedClient(t);
  const { controller, relay, port, ca, token, deviceId } = env;
  const state = await controller.setStartProjects([LOCAL]);
  const projectId = state.startProjects[0]!.id;
  relay.publishTasks(1, [], { startTargets: [{ workspace: LOCAL.workspace, remote: false }], models: [] });
  await controller.revokeDevice(deviceId);
  assert.equal((await call({ port, ca, method: "POST", path: "/api/v1/tasks", token, body: { projectId, prompt: "Go" } })).status, 401);
  assert.equal((await call({ port, ca, path: "/api/v1/start-options", token })).status, 401);
  // Revoked between the listener's check and the controller: still refused, nothing relayed.
  assert.deepEqual(await controller.startTask({ projectId, prompt: "Go" }, { id: deviceId, name: "Phone" }), { kind: "unpaired" });
  assert.equal(env.sentStarts.length, 0);
});

test("start: turning remote control off fails a waiting start and forgets open projects", async (t) => {
  const env = await pairedClient(t);
  const { controller, relay } = env;
  await controller.setStartProjects([LOCAL]);
  relay.publishTasks(1, [], { startTargets: [{ workspace: LOCAL.workspace, remote: false }], models: [] });
  env.setStartAnswer(() => {});
  const waiting = relay.start({ workspace: LOCAL.workspace, remote: false, prompt: "Go", device: { id: "d", name: "Phone" } }, 1);
  relay.setActive(false);
  assert.deepEqual(await waiting, { outcome: "failed", message: "Remote control was turned off." });
  assert.equal(relay.startOwnerOf({ workspace: LOCAL.workspace, remote: false }), null);
});

test("listener: a request target that is not a URL gets 400, not a hanging connection", async (t) => {
  const env = await setUp(t);
  const state = await env.controller.configure({ enabled: true, address: "127.0.0.1", port: env.port });
  assert.equal(state.running, true);
  const stored = JSON.parse(await readFile(env.filePath, "utf8")) as { certificatePem: string };
  const status = await rawTlsRequest({
    port: env.port,
    ca: stored.certificatePem,
    target: "http://[/",
    host: `127.0.0.1:${env.port}`,
  });
  assert.match(status, /^HTTP\/1\.1 400 /u);
});

// ── Concurrent clients and owner restart (specs/remote-control.md, "Concurrent clients") ──

interface MultiWindowHost {
  controller: RemoteControlController;
  relay: RemoteControlRelay;
  order: number[];
  sentActions: Array<{ windowId: number; action: RemoteControlAction }>;
  sentStarts: Array<{ windowId: number; start: RemoteControlStart }>;
  /** The latest window state pushed to each window (watched tasks are owner-only knowledge). */
  windowStates: Map<number, RemoteControlWindowState>;
  onAction: (windowId: number, action: RemoteControlAction) => void;
}

async function multiWindowHost(t: TestContext, filePath: string): Promise<MultiWindowHost> {
  const host: MultiWindowHost = {
    controller: undefined as unknown as RemoteControlController,
    relay: undefined as unknown as RemoteControlRelay,
    order: [1, 2],
    sentActions: [],
    sentStarts: [],
    windowStates: new Map(),
    onAction: () => {},
  };
  host.relay = new RemoteControlRelay({
    now: Date.now,
    windowOrder: () => host.order,
    sendWindowState: (windowId, state) => {
      host.windowStates.set(windowId, state);
    },
    sendAction: (windowId, action) => {
      host.sentActions.push({ windowId, action });
      queueMicrotask(() => host.onAction(windowId, action));
      return true;
    },
    sendStart: (windowId, start) => {
      host.sentStarts.push({ windowId, start });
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

async function pairClient(host: MultiWindowHost, port: number, ca: string, deviceName: string) {
  const state = await host.controller.startPairing();
  const paired = await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: state.pairing!.code, deviceName } });
  assert.equal(paired.status, 200);
  return { token: String(paired.body.token), deviceId: (paired.body.device as { id: string }).id, name: deviceName };
}

const summary = (taskId: string, title: string, remote: boolean) => ({
  taskId,
  title,
  project: "app",
  remote,
  status: "running" as const,
  since: 1,
});

test("clients: two paired clients reach distinct windows concurrently, and stale, foreign and revoked ones cannot cross", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-remote-control-clients-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const filePath = join(home, "remote-control.json");
  const port = await freePort();
  const host = await multiWindowHost(t, filePath);
  const { controller, relay } = host;
  await controller.configure({ enabled: true, address: "127.0.0.1", port });
  const ca = (JSON.parse(await readFile(filePath, "utf8")) as { certificatePem: string }).certificatePem;
  const phoneA = await pairClient(host, port, ca, "Phone A");
  const phoneB = await pairClient(host, port, ca, "Phone B");
  assert.notEqual(phoneA.deviceId, phoneB.deviceId);

  // Window 1 holds a local project; window 2 a remote project with the same path and a task id the
  // first window also reports (a restored or reused id). Window 2 is frontmost, but window 1
  // reported the shared id first, so it keeps it.
  host.order = [2, 1];
  relay.publishTasks(1, [summary("task-local", "Local task", false), summary("task-shared", "Shared in 1", false)], {
    startTargets: [{ workspace: LOCAL.workspace, remote: false }],
    models: [],
  });
  relay.publishTasks(2, [summary("task-remote", "Remote task", true), summary("task-shared", "Shared in 2", true)], {
    startTargets: [{ workspace: REMOTE.workspace, remote: true }],
    models: [],
  });
  const list = await call({ port, ca, path: "/api/v1/tasks", token: phoneA.token });
  assert.deepEqual(
    (list.body.tasks as Array<{ taskId: string; title: string }>).map((task) => `${task.taskId}:${task.title}`).sort(),
    ["task-local:Local task", "task-remote:Remote task", "task-shared:Shared in 1"],
  );
  assert.equal(relay.ownerOf("task-shared"), 1, "the first reporter keeps the id whatever the window order");
  host.order = [1, 2];
  relay.publishTasks(2, [summary("task-remote", "Remote task", true), summary("task-shared", "Shared in 2", true)], {
    startTargets: [{ workspace: REMOTE.workspace, remote: true }],
    models: [],
  });
  assert.equal(relay.ownerOf("task-shared"), 1);
  assert.equal(relay.taskTitle("task-shared"), "Shared in 1");

  // Concurrent actions from two clients: answers arrive out of order, each reaches only its own caller.
  const held: Array<{ windowId: number; action: RemoteControlAction }> = [];
  host.onAction = (windowId, action) => {
    held.push({ windowId, action });
  };
  const act = (client: { token: string }, taskId: string, text: string) =>
    call({ port, ca, method: "POST", path: `/api/v1/tasks/${taskId}/actions`, token: client.token, body: { action: "reply", text } });
  const fromA = act(phoneA, "task-local", "from A");
  const fromB = act(phoneB, "task-remote", "from B");
  while (held.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  const toWindow1 = held.find((entry) => entry.windowId === 1)!;
  const toWindow2 = held.find((entry) => entry.windowId === 2)!;
  assert.deepEqual([toWindow1.action.taskId, toWindow1.action.device.name], ["task-local", "Phone A"]);
  assert.deepEqual([toWindow2.action.taskId, toWindow2.action.device.name], ["task-remote", "Phone B"]);
  // Window 2 cannot answer window 1's action, and the answers come back in reverse order.
  relay.resolveAction(2, { actionId: toWindow1.action.actionId, outcome: "done", commandId: "forged" });
  relay.resolveAction(1, { actionId: toWindow2.action.actionId, outcome: "done", commandId: "forged" });
  relay.resolveAction(2, { actionId: toWindow2.action.actionId, outcome: "refused", message: "Window 2 says no." });
  relay.resolveAction(1, { actionId: toWindow1.action.actionId, outcome: "done", commandId: "command-a" });
  assert.deepEqual((await fromB).body, { outcome: "refused", message: "Window 2 says no." });
  assert.deepEqual((await fromA).body, { outcome: "done" });
  assert.deepEqual(controller.sentMessages(), [{ commandId: "command-a", device: "Phone A" }]);

  // The shared id goes to its owner (window 1) even though window 2 is frontmost and reports it too.
  host.order = [2, 1];
  held.length = 0;
  const shared = act(phoneA, "task-shared", "to shared");
  while (held.length < 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(held[0]!.windowId, 1);
  relay.resolveAction(1, { actionId: held[0]!.action.actionId, outcome: "done" });
  await shared;

  // A start for the local entry never lands in the remote window with the same path.
  const state = await controller.setStartProjects([LOCAL, REMOTE]);
  const localId = state.startProjects.find((entry) => !entry.remote)!.id;
  const remoteId = state.startProjects.find((entry) => entry.remote)!.id;
  const startFromA = call({ port, ca, method: "POST", path: "/api/v1/tasks", token: phoneA.token, body: { projectId: localId, prompt: "Local" } });
  const startFromB = call({ port, ca, method: "POST", path: "/api/v1/tasks", token: phoneB.token, body: { projectId: remoteId, prompt: "Remote" } });
  while (host.sentStarts.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  const localStart = host.sentStarts.find((entry) => entry.start.workspace === LOCAL.workspace)!;
  const remoteStart = host.sentStarts.find((entry) => entry.start.workspace === REMOTE.workspace)!;
  assert.deepEqual([localStart.windowId, localStart.start.remote, localStart.start.device.name], [1, false, "Phone A"]);
  assert.deepEqual([remoteStart.windowId, remoteStart.start.remote, remoteStart.start.device.name], [2, true, "Phone B"]);
  relay.resolveStart(1, { startId: localStart.start.startId, outcome: "done", taskId: "new-local" });
  relay.resolveStart(2, { startId: remoteStart.start.startId, outcome: "done", taskId: "new-remote" });
  assert.deepEqual((await startFromA).body, { outcome: "done", taskId: "new-local" });
  assert.deepEqual((await startFromB).body, { outcome: "done", taskId: "new-remote" });

  // Stale lease: a watched task's detail from a window that does not own it is ignored, and a
  // window that closes mid-action fails that action without touching the other window's work.
  const detail = (taskId: string) => ({ taskId, detail: { items: [], pending: null, taskTitle: "x" } as never });
  assert.equal((await call({ port, ca, path: "/api/v1/tasks/task-local", token: phoneA.token })).body.state, "loading");
  relay.publishDetail(2, detail("task-local"));
  assert.equal((await call({ port, ca, path: "/api/v1/tasks/task-local", token: phoneB.token })).body.state, "loading", "a foreign window cannot supply it");
  held.length = 0;
  const closing = act(phoneA, "task-local", "while closing");
  while (held.length < 1) await new Promise((resolve) => setTimeout(resolve, 10));
  relay.forgetWindow(1);
  assert.deepEqual((await closing).body, { outcome: "failed", message: "The window closed on your Mac." });
  relay.resolveAction(1, { actionId: held[0]!.action.actionId, outcome: "done" });
  const sentBefore = host.sentActions.length;
  const gone = await act(phoneB, "task-local", "after close");
  assert.deepEqual(gone.body, { outcome: "failed", message: "This task is not open on your Mac." });
  assert.equal(host.sentActions.length, sentBefore, "nothing is relayed for a task no window holds");
  assert.equal(relay.ownerOf("task-shared"), 2, "when its owner goes, the id moves to the window that still reports it");

  // Revoked client: refused everywhere, the other client keeps working.
  await controller.revokeDevice(phoneA.deviceId);
  assert.equal((await call({ port, ca, path: "/api/v1/tasks", token: phoneA.token })).status, 401);
  assert.equal((await act(phoneA, "task-remote", "revoked")).status, 401);
  assert.equal((await call({ port, ca, path: "/api/v1/tasks", token: phoneB.token })).status, 200);
});

test("clients: owner shutdown closes access and a restart restores only inert configuration", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-remote-control-restart-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const filePath = join(home, "remote-control.json");
  const port = await freePort();
  const first = await multiWindowHost(t, filePath);
  await first.controller.configure({ enabled: true, address: "127.0.0.1", port });
  const ca = (JSON.parse(await readFile(filePath, "utf8")) as { certificatePem: string }).certificatePem;
  const phone = await pairClient(first, port, ca, "Phone");
  first.relay.publishTasks(1, [summary("task-1", "Task", false)], { startTargets: [{ workspace: LOCAL.workspace, remote: false }], models: [] });
  await first.controller.setStartProjects([LOCAL]);

  // An action and a pairing are in flight when the owner shuts down.
  first.onAction = () => {};
  const inFlight = call({ port, ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token: phone.token, body: { action: "reply", text: "queued" } }).catch(
    (error: unknown) => error,
  );
  while (first.sentActions.length < 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await first.controller.startPairing();
  assert.ok(first.controller.getState().pairing);
  await first.controller.shutdown();
  const ended = await inFlight;
  assert.ok(ended instanceof Error || (ended as Reply).status !== 200 || (ended as Reply).body.outcome === "failed", "the pending command did not complete");
  await assert.rejects(call({ port, ca, path: "/api/v1/session", token: phone.token }), /ECONNREFUSED/u);
  assert.equal(first.relay.isActive(), false);
  assert.deepEqual(first.relay.tasks.get().value, []);

  // Restart: the same file, a new owner. Configuration and paired devices come back; nothing else.
  const second = await multiWindowHost(t, filePath);
  const restored = second.controller.getState();
  assert.equal(restored.running, true);
  assert.equal(restored.devices.length, 1);
  assert.equal(restored.startProjects.length, 1);
  assert.equal(restored.pairing, null, "no pairing session survives a restart");
  assert.equal(second.sentActions.length, 0, "no client command is replayed");
  assert.equal(second.sentStarts.length, 0);
  const tasks = await call({ port, ca, path: "/api/v1/tasks", token: phone.token });
  assert.deepEqual(tasks.body.tasks, [], "no task is known until a window reports it");
  assert.equal((await call({ port, ca, path: "/api/v1/start-options", token: phone.token })).status, 200);
  assert.deepEqual(
    (await call({ port, ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token: phone.token, body: { action: "stop" } })).body,
    { outcome: "failed", message: "This task is not open on your Mac." },
  );
  assert.equal(second.sentActions.length, 0, "the old task id reaches no window after restart");
  assert.deepEqual(restored.activity.filter((entry) => entry.outcome === "done" && entry.action === "reply"), []);
});


const detailReport = (taskId: string, title: string, text: string): RemoteControlTaskDetailReport => ({
  taskId,
  detail: {
    taskId,
    title,
    status: "done",
    canStop: false,
    canReply: true,
    items: [{ kind: "assistant", id: 1, text, streaming: false, at: 1 }],
    olderItemsOmitted: false,
    pending: null,
  },
});

test("clients: the same task id in two windows stays with its first owner for reads, watches and actions", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-remote-control-sticky-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const filePath = join(home, "remote-control.json");
  const port = await freePort();
  const host = await multiWindowHost(t, filePath);
  const { controller, relay } = host;
  await controller.configure({ enabled: true, address: "127.0.0.1", port });
  const ca = (JSON.parse(await readFile(filePath, "utf8")) as { certificatePem: string }).certificatePem;
  const phone = await pairClient(host, port, ca, "Phone");

  // Window 1 reports the id first; window 2 (frontmost) reports the same id with its own summary.
  host.order = [2, 1];
  relay.publishTasks(1, [{ ...summary("task-shared", "Shared in 1", false), status: "done" }]);
  relay.publishTasks(2, [{ ...summary("task-shared", "Shared in 2", true), status: "failed" }]);
  assert.equal(relay.ownerOf("task-shared"), 1);
  const list = await call({ port, ca, path: "/api/v1/tasks", token: phone.token });
  assert.deepEqual(
    (list.body.tasks as Array<{ taskId: string; title: string; status: string; remote: boolean }>).map(
      (task) => `${task.taskId}:${task.title}:${task.status}:${task.remote}`,
    ),
    ["task-shared:Shared in 1:done:false"],
    "the second window's summary for the same id is never listed",
  );
  // Re-reporting while frontmost still cannot take the entry over.
  relay.publishTasks(2, [{ ...summary("task-shared", "Shared in 2 again", true), status: "running" }]);
  assert.equal(relay.ownerOf("task-shared"), 1);
  assert.equal(relay.taskTitle("task-shared"), "Shared in 1");

  // Reads: only the owner's detail is served; the foreign window's is dropped, and only the
  // owner is told a device is watching the task.
  const read = () => call({ port, ca, path: "/api/v1/tasks/task-shared", token: phone.token });
  assert.equal((await read()).body.state, "loading");
  assert.deepEqual(host.windowStates.get(1)?.watchedTaskIds, ["task-shared"]);
  assert.deepEqual(host.windowStates.get(2)?.watchedTaskIds, [], "the non-owner never learns of the watch");
  relay.publishDetail(2, detailReport("task-shared", "Shared in 2", "detail from window two"));
  assert.equal((await read()).body.state, "loading", "a foreign detail for the shared id is ignored");
  relay.publishDetail(1, detailReport("task-shared", "Shared in 1", "detail from window one"));
  const ready = await read();
  assert.equal(ready.body.state, "ready");
  assert.match(JSON.stringify(ready.body), /detail from window one/u);
  assert.doesNotMatch(JSON.stringify(ready.body), /detail from window two/u);

  // A waiting read wakes for the owner's next detail only; the foreign window cannot wake it.
  let woke = false;
  const waiting = call({ port, ca, path: `/api/v1/tasks/task-shared?after=${String(ready.body.version)}`, token: phone.token }).then((reply) => {
    woke = true;
    return reply;
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  relay.publishDetail(2, detailReport("task-shared", "Shared in 2", "newer detail from window two"));
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(woke, false, "a foreign detail does not wake the owner's watch");
  relay.publishDetail(1, detailReport("task-shared", "Shared in 1", "newer detail from window one"));
  const woken = await waiting;
  assert.equal(woke, true);
  assert.match(JSON.stringify(woken.body), /newer detail from window one/u);

  // Actions: relayed to the owner alone, and only the owner can answer.
  const held: Array<{ windowId: number; action: RemoteControlAction }> = [];
  host.onAction = (windowId, action) => {
    held.push({ windowId, action });
  };
  let answered = false;
  const acting = call({
    port,
    ca,
    method: "POST",
    path: "/api/v1/tasks/task-shared/actions",
    token: phone.token,
    body: { action: "reply", text: "to the owner" },
  }).then((reply) => {
    answered = true;
    return reply;
  });
  while (held.length < 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(held[0]!.windowId, 1, "the shared id's action reaches only its owner");
  relay.resolveAction(2, { actionId: held[0]!.action.actionId, outcome: "done", commandId: "forged-shared" });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(answered, false, "the non-owner cannot answer the shared id's action");
  relay.resolveAction(1, { actionId: held[0]!.action.actionId, outcome: "done", commandId: "command-shared" });
  assert.deepEqual((await acting).body, { outcome: "done" });
  assert.deepEqual(controller.sentMessages(), [{ commandId: "command-shared", device: "Phone" }]);

  // When the owner stops reporting the id, the surviving window takes over: the watch returns
  // to "loading" (the old detail no longer applies) and the new owner's detail is served.
  relay.publishTasks(1, []);
  assert.equal(relay.ownerOf("task-shared"), 2);
  assert.equal(relay.taskTitle("task-shared"), "Shared in 2 again");
  assert.equal((await read()).body.state, "loading", "the moved task's old detail is dropped");
  relay.publishDetail(1, detailReport("task-shared", "Shared in 1", "stale detail from window one"));
  assert.equal((await read()).body.state, "loading", "the previous owner can no longer supply it");
  relay.publishDetail(2, detailReport("task-shared", "Shared in 2 again", "detail from the new owner"));
  const moved = await read();
  assert.equal(moved.body.state, "ready");
  assert.match(JSON.stringify(moved.body), /detail from the new owner/u);
});

test("clients: shutdown ends long polls promptly and a racing reply is never replayed after restart", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-remote-control-shutdown-race-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const filePath = join(home, "remote-control.json");
  const port = await freePort();
  const first = await multiWindowHost(t, filePath);
  await first.controller.configure({ enabled: true, address: "127.0.0.1", port });
  const ca = (JSON.parse(await readFile(filePath, "utf8")) as { certificatePem: string }).certificatePem;
  const phone = await pairClient(first, port, ca, "Phone");
  first.relay.publishTasks(1, [summary("task-1", "Task", false)], {
    startTargets: [{ workspace: LOCAL.workspace, remote: false }],
    models: [],
  });
  await first.controller.setStartProjects([LOCAL]);

  // Current versions, so both reads below are genuine long polls (they would wait 25 s).
  const listVersion = (await call({ port, ca, path: "/api/v1/tasks", token: phone.token })).body.version;
  assert.equal((await call({ port, ca, path: "/api/v1/tasks/task-1", token: phone.token })).body.state, "loading");
  first.relay.publishDetail(1, detailReport("task-1", "Task", "detail before shutdown"));
  const detailVersion = (await call({ port, ca, path: "/api/v1/tasks/task-1", token: phone.token })).body.version;

  // A task-list long poll, a task-detail long poll and a reply are all in flight at shutdown.
  first.onAction = () => {};
  const settled = (pending: Promise<Reply>) => pending.catch((error: unknown) => error);
  const listPoll = settled(call({ port, ca, path: `/api/v1/tasks?after=${String(listVersion)}`, token: phone.token }));
  const detailPoll = settled(call({ port, ca, path: `/api/v1/tasks/task-1?after=${String(detailVersion)}`, token: phone.token }));
  const racedReply = settled(
    call({ port, ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token: phone.token, body: { action: "reply", text: "raced reply" } }),
  );
  while (first.sentActions.length < 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const racedActionId = first.sentActions[0]!.action.actionId;

  const startedAt = Date.now();
  await first.controller.shutdown();
  const prompt = <T,>(pending: Promise<T>) => {
    let wait: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([pending, new Promise<"still waiting">((resolve) => (wait = setTimeout(() => resolve("still waiting"), 5_000)))]).finally(() => clearTimeout(wait));
  };
  const [listEnded, detailEnded, replyEnded] = await Promise.all([prompt(listPoll), prompt(detailPoll), prompt(racedReply)]);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 5_000, `shutdown ended every in-flight request promptly (${elapsedMs} ms, not the 25 s poll)`);
  for (const ended of [listEnded, detailEnded]) {
    assert.notEqual(ended, "still waiting", "a long poll ends at shutdown instead of hanging");
    assert.ok(ended instanceof Error || (ended as Reply).status !== 200, "a long poll held across shutdown does not answer as if nothing happened");
  }
  assert.notEqual(replyEnded, "still waiting");
  assert.ok(
    replyEnded instanceof Error || (replyEnded as Reply).body.outcome === "failed",
    "the reply in flight at shutdown fails; it is never reported done",
  );
  assert.equal(first.relay.isActive(), false);

  // The window's answer races in after shutdown: it must be dropped, not recorded as sent.
  first.relay.resolveAction(1, { actionId: racedActionId, outcome: "done", commandId: "raced-command" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(first.controller.sentMessages(), [], "a post-shutdown answer records no sent message");
  assert.deepEqual(
    first.controller.getState().activity.filter((entry) => entry.action === "reply" && entry.outcome === "done"),
    [],
    "the raced reply is not recorded as done",
  );

  // Restart from the same file: nothing is replayed and no task is known.
  const second = await multiWindowHost(t, filePath);
  assert.equal(second.controller.getState().running, true);
  assert.equal(second.sentActions.length, 0, "the raced reply is not relayed again after restart");
  assert.equal(second.sentStarts.length, 0);
  assert.deepEqual(second.controller.sentMessages(), []);
  const stalePoll = await call({ port, ca, path: `/api/v1/tasks?after=${String(listVersion)}`, token: phone.token });
  assert.equal(stalePoll.status, 200);
  assert.deepEqual(stalePoll.body.tasks, [], "a client polling with a pre-restart version re-syncs to no tasks");
  assert.equal((await call({ port, ca, path: "/api/v1/tasks/task-1", token: phone.token })).status, 404);
  assert.deepEqual(
    (await call({ port, ca, method: "POST", path: "/api/v1/tasks/task-1/actions", token: phone.token, body: { action: "reply", text: "raced reply" } })).body,
    { outcome: "failed", message: "This task is not open on your Mac." },
  );
  assert.equal(second.sentActions.length, 0, "the pre-restart task id reaches no window");
  // Even once a window reports tasks again, the raced command never reappears.
  second.relay.publishTasks(1, [summary("task-1", "Task", false)]);
  assert.deepEqual(second.controller.sentMessages(), []);
  assert.equal(second.sentActions.length, 0);
});

const protectedFixture = {
  privateKeyPem: "synthetic-existing-private-key",
  devices: [{ id: "existing-device", name: "Fixture phone", tokenHash: "1".repeat(64), pairedAt: 1, lastSeenAt: 2 }],
  activity: [{ at: 3, device: "Fixture phone", action: "reply", outcome: "done", commandId: "existing-command" }],
  startProjects: [{ id: "existing-project", name: "Fixture project", workspace: "/fixture/project", remote: false }],
};

async function disabledProtectedFile() {
  return JSON.stringify({
    version: 1,
    config: { enabled: false, address: "127.0.0.1", port: 47831 },
    certificatePem: null,
    sealed: await fakeEncryption.encrypt(JSON.stringify(protectedFixture)),
  });
}

function observedEncryption() {
  const calls = { probe: 0, encrypt: 0, decrypt: 0 };
  return {
    calls,
    encryptionAvailable: async () => { calls.probe++; return true; },
    encryption: {
      encrypt: async (value: string) => { calls.encrypt++; return fakeEncryption.encrypt(value); },
      decrypt: async (value: string) => { calls.decrypt++; return fakeEncryption.decrypt(value); },
    },
  };
}

test("credential admission: default startup and generic reads never request OS credentials", async (t) => {
  const observed = observedEncryption();
  const env = await setUp(t, observed);
  const state = env.controller.getState();
  await env.controller.tick();
  env.controller.getState();
  assert.deepEqual(observed.calls, { probe: 0, encrypt: 0, decrypt: 0 }, "ordinary startup/read/tick is native-inert");
  assert.equal(state.available, null, "availability is unchecked, not fabricated true or unavailable");
  assert.equal(state.running, false);
  assert.equal(state.error, null);
});

test("credential admission: disabled sealed startup leaves protected bytes opaque", async (t) => {
  const initialFile = await disabledProtectedFile();
  const observed = observedEncryption();
  const env = await setUp(t, { ...observed, initialFile });
  assert.deepEqual(observed.calls, { probe: 0, encrypt: 0, decrypt: 0 });
  assert.equal(await readFile(env.filePath, "utf8"), initialFile, "opening the app changes no saved bytes");
  const state = env.controller.getState() as RemoteControlState & { protectedDataLoaded?: boolean };
  assert.equal(state.available, null);
  assert.equal(state.protectedDataLoaded, false, "opaque data is explicitly not loaded");
  assert.equal(state.config.enabled, false);
});

test("credential admission: disabled address and port edits preserve the exact sealed envelope", async (t) => {
  const initialFile = await disabledProtectedFile();
  const observed = observedEncryption();
  const env = await setUp(t, { ...observed, initialFile });
  Object.assign(observed.calls, { probe: 0, encrypt: 0, decrypt: 0 });
  const state = await env.controller.configure({ enabled: false, address: "127.0.0.1", port: env.port });
  const stored = JSON.parse(await readFile(env.filePath, "utf8"));
  assert.deepEqual(observed.calls, { probe: 0, encrypt: 0, decrypt: 0 }, "public disabled edits need no native secret operation");
  assert.equal(stored.sealed, JSON.parse(initialFile).sealed);
  assert.equal(stored.certificatePem, null);
  assert.deepEqual(stored.config, { enabled: false, address: "127.0.0.1", port: env.port });
  assert.equal(state.running, false);
});

test("credential admission: address refusal precedes native access", async (t) => {
  const observed = observedEncryption();
  const env = await setUp(t, observed);
  Object.assign(observed.calls, { probe: 0, encrypt: 0, decrypt: 0 });
  const state = await env.controller.configure({ enabled: true, address: "0.0.0.0", port: env.port });
  assert.match(state.error ?? "", /every network interface/u);
  assert.deepEqual(observed.calls, { probe: 0, encrypt: 0, decrypt: 0 });
  assert.equal(state.running, false);
});

test("credential admission: explicit enable refuses native denial without changing protected data", async (t) => {
  const initialFile = await disabledProtectedFile();
  let probes = 0;
  const observed = observedEncryption();
  const env = await setUp(t, { ...observed, initialFile, encryptionAvailable: async () => { probes++; return false; } });
  probes = 0;
  Object.assign(observed.calls, { probe: 0, encrypt: 0, decrypt: 0 });
  const state = await env.controller.configure({ enabled: true, address: "127.0.0.1", port: env.port });
  assert.equal(probes, 1, "the deliberate enable, not prior startup, requests genuine availability");
  assert.equal(state.available, false);
  assert.equal(state.config.enabled, false);
  assert.equal(state.running, false);
  assert.match(state.error ?? "", /OS credential storage is unavailable/u);
  assert.deepEqual(observed.calls, { probe: 0, encrypt: 0, decrypt: 0 });
  assert.equal(await readFile(env.filePath, "utf8"), initialFile);
});

test("credential admission: a rejected native probe is reported and can be explicitly retried", async (t) => {
  const initialFile = await disabledProtectedFile();
  let rejectProbe = false;
  let probes = 0;
  const env = await setUp(t, { initialFile, encryptionAvailable: async () => {
    probes++;
    if (rejectProbe) throw new Error("synthetic OS denial");
    return true;
  } });
  probes = 0;
  rejectProbe = true;
  let state = await env.controller.configure({ enabled: true, address: "127.0.0.1", port: env.port });
  assert.equal(state.available, false);
  assert.equal(state.running, false);
  assert.equal(state.config.enabled, false);
  assert.equal(await readFile(env.filePath, "utf8"), initialFile);
  rejectProbe = false;
  state = await env.controller.configure({ enabled: true, address: "127.0.0.1", port: env.port });
  assert.equal(probes, 2, "only the two explicit attempts probe");
  assert.equal(state.available, true);
  assert.equal(state.running, true);
  // A device stored before scopes existed shows the legacy phone grant (read + operate).
  // The opt-in phone pages (rows 3218-3220) are all off for a device stored before they existed.
  assert.deepEqual(state.devices, [{ id: "existing-device", name: "Fixture phone", pairedAt: 1, lastSeenAt: 2, scopes: ["orchestration:read", "orchestration:operate"], phoneAccess: { workspace: false, schedules: false, settings: false, answerQuestions: false } }]);
  assert.deepEqual(state.startProjects, protectedFixture.startProjects);
  assert.deepEqual(state.activity, protectedFixture.activity);
});

test("credential admission: hydration before a protected edit retains keys devices allowlist and history", async (t) => {
  const initialFile = await disabledProtectedFile();
  const observed = observedEncryption();
  const env = await setUp(t, { ...observed, initialFile });
  Object.assign(observed.calls, { probe: 0, encrypt: 0, decrypt: 0 });
  const state = await env.controller.setStartProjects([{ name: "Renamed fixture", workspace: "/fixture/project", remote: false }]);
  assert.equal(observed.calls.probe, 1);
  assert.equal(observed.calls.decrypt, 1, "existing protected state is hydrated before mutation");
  const disk = JSON.parse(await readFile(env.filePath, "utf8"));
  const sealed = JSON.parse(await fakeEncryption.decrypt(disk.sealed));
  assert.equal(sealed.privateKeyPem, protectedFixture.privateKeyPem);
  assert.deepEqual(sealed.devices, protectedFixture.devices);
  assert.deepEqual(sealed.activity, protectedFixture.activity);
  assert.deepEqual(sealed.startProjects, [{ ...protectedFixture.startProjects[0], name: "Renamed fixture" }]);
  assert.equal(state.running, false);
  assert.equal(state.config.enabled, false);
  assert.equal((state as RemoteControlState & { protectedDataLoaded?: boolean }).protectedDataLoaded, true);
});

test("credential admission: unreadable protected state and headers are never replaced", async (t) => {
  const valid = JSON.parse(await disabledProtectedFile());
  valid.sealed = "sealed:unreadable";
  const initialFile = JSON.stringify(valid);
  const observed = observedEncryption();
  const env = await setUp(t, { ...observed, initialFile });
  let state = await env.controller.configure({ enabled: true, address: "127.0.0.1", port: env.port });
  assert.equal(state.running, false);
  assert.equal(state.config.enabled, false);
  assert.equal((state as RemoteControlState & { protectedDataLoaded?: boolean }).protectedDataLoaded, false);
  assert.equal(await readFile(env.filePath, "utf8"), initialFile);
  await writeFile(env.filePath, "{invalid-header");
  state = await env.controller.configure({ enabled: false, address: "127.0.0.1", port: env.port });
  assert.match(state.error ?? "", /could not be saved/u);
  assert.equal(await readFile(env.filePath, "utf8"), "{invalid-header");
});


test("credential admission: disabled cold restart retains opaque protected history", async (t) => {
  const observed = observedEncryption();
  const env = await setUp(t, { ...observed, initialFile: await disabledProtectedFile() });
  await env.controller.setStartProjects([{ name: "Renamed fixture", workspace: "/fixture/project", remote: false }]);
  const saved = await readFile(env.filePath, "utf8");
  await env.controller.shutdown();
  const restarted = observedEncryption();
  const next = await setUp(t, { ...restarted, initialFile: saved });
  assert.deepEqual(restarted.calls, { probe: 0, encrypt: 0, decrypt: 0 });
  assert.equal(next.controller.getState().available, null);
  assert.equal((next.controller.getState() as RemoteControlState & { protectedDataLoaded?: boolean }).protectedDataLoaded, false);
  assert.equal(await readFile(next.filePath, "utf8"), saved);
});

test("credential admission: previously enabled startup restores only after genuine native access", async (t) => {
  const env = await setUp(t);
  await env.controller.configure({ enabled: true, address: "127.0.0.1", port: env.port });
  const saved = await readFile(env.filePath, "utf8");
  await env.controller.shutdown();
  const observed = observedEncryption();
  const next = await setUp(t, { ...observed, initialFile: saved });
  assert.equal(observed.calls.probe, 1);
  assert.equal(observed.calls.decrypt, 1);
  assert.equal(next.controller.getState().available, true);
  assert.equal(next.controller.getState().running, true);
  assert.equal(await readFile(next.filePath, "utf8"), saved, "valid certificate and encrypted record are not resealed at restart");
});
