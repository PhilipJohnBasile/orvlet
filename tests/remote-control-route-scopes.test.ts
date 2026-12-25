// Run with: pnpm exec tsx --test tests/remote-control-route-scopes.test.ts
// Deny-by-default scope enforcement across /api/v1/* routes (specs/remote-control.md) and
// server-side authority enforcement on peerSourceControl (specs/peer-environments.md).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RemoteControlArtifactRequest, RemoteControlState } from "../packages/shared/src/index.ts";
import type { LinkAccessMode, SourceControlShareLevel } from "../packages/shared/src/peer-environments.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { resolveApiRouteScopePolicy } from "../packages/desktop/src/main/remoteControl/remoteControlHttp.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { createGhSourceControl, type GhRunResult } from "../packages/desktop/src/main/peerEnvironments/peerSourceControl.ts";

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
    const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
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
          ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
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

const PROJECT = "/Users/me/app";
const VERSION_HASH = "1".repeat(64);
const ARTIFACT_ID = "a".repeat(24);

async function setUp(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-rc-scopes-"));
  const port = await freePort();
  let clock = Date.now();
  const hostLabs = { on: true };
  const hostShare = { level: "act" as SourceControlShareLevel };
  const peerGhCalls: string[][] = [];
  const prGhCalls: Array<{ cwd: string; args: string[] }> = [];
  const artifactRequests: RemoteControlArtifactRequest[] = [];

  const sourceControl = createGhSourceControl({
    now: () => clock,
    level: () => hostShare.level,
    run: async (args): Promise<GhRunResult> => {
      peerGhCalls.push(args);
      if (args[0] === "auth") return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      if (args[1] === "view") return { exitCode: 0, stdout: JSON.stringify({ number: 7, title: "Scoped PR", state: "OPEN" }), stderr: "", timedOut: false };
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  });

  const relay = new RemoteControlRelay({
    now: () => clock,
    windowOrder: () => [1],
    sendWindowState: () => {},
    sendAction: (_windowId, action) => {
      queueMicrotask(() => relay.resolveAction(1, { actionId: action.actionId, outcome: "done" }));
      return true;
    },
    sendStart: (_windowId, start) => {
      queueMicrotask(() => relay.resolveStart(1, { startId: start.startId, outcome: "done", taskId: "task-new", commandId: "cmd-1" }));
      return true;
    },
    sendArtifactRequest: (windowId, request) => {
      artifactRequests.push(request);
      if (request.kind === "read") {
        queueMicrotask(() => relay.resolveArtifact(windowId, { requestId: request.requestId, outcome: "done", text: "# Shared doc\n" }));
      }
      return true;
    },
    sentMessages: () => [],
  });

  const filePath = join(home, "remote-control.json");
  const controller = new RemoteControlController({
    store: new RemoteControlStore(filePath, fakeEncryption),
    relay,
    listInterfaces: () => [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: (_state: RemoteControlState) => {},
    logger: { info: () => {}, warn: () => {} },
    now: () => clock,
    hostInfo: () => ({ name: "Host Mac", version: "test" }),
    uploadsPath: join(home, "uploads"),
    linksEnabled: () => hostLabs.on,
    runGh: async (cwd, args) => {
      prGhCalls.push({ cwd, args });
      if (args[1] === "list") {
        return JSON.stringify([{ number: 9, title: "Offline PR", state: "OPEN", author: { login: "dev" }, updatedAt: "2026-11-18T00:00:00Z" }]);
      }
      if (args[1] === "view") {
        return JSON.stringify({ number: 9, title: "Offline PR", state: "OPEN", author: { login: "dev" }, updatedAt: "2026-11-18T00:00:00Z", body: "Details", files: [] });
      }
      return "+line\n";
    },
    peer: {
      resources: () => ({ name: "Host Mac", cpuLoad: 0.2, memoryUsed: 0.3 }),
      usage: async () => ({ status: "ready", tokens: 42, costUsd: 0.1 }),
      sourceControl,
    },
  });

  await controller.initialize();
  const started = await controller.configure({ enabled: true, address: "127.0.0.1", port });
  assert.equal(started.running, true);
  await controller.setStartProjects([{ workspace: PROJECT, remote: false, name: "app" }]);
  const projectId = controller.getState().startProjects[0]!.id;
  relay.publishTasks(1, [{ taskId: "task-1", title: "Task", project: "app", remote: false, status: "running", since: 1 }], {
    startTargets: [{ workspace: PROJECT, remote: false }],
    models: [],
    openWorkspaces: [{ workspace: PROJECT, remote: false }],
    limits: [{ provider: "openai", observedAt: "2026-11-18T00:00:00Z", windows: [{ name: "requests", limit: 100, remaining: 99 }] }],
  });
  const ca = (JSON.parse(await readFile(filePath, "utf8")) as { certificatePem: string }).certificatePem;

  t.after(async () => {
    await controller.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const pairDevice = async (deviceName: string, scopes?: string[]) => {
    const pairing = await controller.startPairing(scopes);
    const res = await call({ port, ca, method: "POST", path: "/api/v1/pair", body: { code: pairing.pairing!.code, deviceName } });
    assert.equal(res.status, 200);
    return { token: String(res.body.token), id: (res.body.device as { id: string }).id, name: (res.body.device as { name: string }).name };
  };

  const pairLink = async (ceiling: LinkAccessMode, requested: LinkAccessMode = ceiling, machine = "Peer Mac") => {
    const pairing = await controller.startPairing([], ceiling);
    const res = await call({
      port,
      ca,
      method: "POST",
      path: "/api/v1/pair",
      body: { code: pairing.pairing!.code, deviceName: machine, link: { access: requested, machine } },
    });
    assert.equal(res.status, 200);
    return { token: String(res.body.token), id: (res.body.device as { id: string }).id, name: (res.body.device as { name: string }).name };
  };

  const api = (method: string, path: string, token: string, body?: unknown) =>
    call({ port, ca, method, path, token, ...(body !== undefined ? { body } : {}) });

  return {
    controller,
    port,
    ca,
    projectId,
    hostLabs,
    hostShare,
    peerGhCalls,
    prGhCalls,
    artifactRequests,
    sourceControl,
    pairDevice,
    pairLink,
    api,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test("deny-by-default scope table: maps every supported route and rejects unmapped routes", () => {
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "session"), { kind: "authenticated" });
  assert.deepEqual(resolveApiRouteScopePolicy("POST", "session/renew"), { kind: "authenticated" });
  assert.deepEqual(resolveApiRouteScopePolicy("POST", "signout"), { kind: "authenticated" });
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "peer/threads"), { kind: "scopes", scopes: ["orchestration:read"] });
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "peer/links"), { kind: "scopes", scopes: ["orchestration:read"] });
  assert.deepEqual(resolveApiRouteScopePolicy("POST", "peer/pairing-broker"), {
    kind: "scopes",
    scopes: ["orchestration:read", "orchestration:operate"],
  });
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "limits"), { kind: "scopes", scopes: ["orchestration:read"] });
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "pull-requests"), { kind: "scopes", scopes: ["orchestration:read"] });
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "pull-requests/proj~9"), { kind: "scopes", scopes: ["orchestration:read"] });
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "artifacts"), { kind: "scopes", scopes: ["orchestration:read"] });
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "artifacts/share-1"), { kind: "scopes", scopes: ["orchestration:read"] });
  assert.deepEqual(resolveApiRouteScopePolicy("POST", "artifacts/share-1/suggestions"), { kind: "scopes", scopes: ["orchestration:operate"] });
  assert.deepEqual(resolveApiRouteScopePolicy("POST", "source-control"), { kind: "scopes", scopes: ["orchestration:read"] });
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "source-control/status"), { kind: "scopes", scopes: ["orchestration:read"] });
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "usage"), { kind: "scopes", scopes: ["diagnostics:read"] });
  assert.deepEqual(resolveApiRouteScopePolicy("POST", "dictation"), { kind: "scopes", scopes: ["orchestration:read", "orchestration:operate"] });

  assert.deepEqual(resolveApiRouteScopePolicy("POST", "limits"), { kind: "unmapped" });
  assert.deepEqual(resolveApiRouteScopePolicy("GET", "unknown-route"), { kind: "unmapped" });
  assert.deepEqual(resolveApiRouteScopePolicy("DELETE", "tasks/task-1"), { kind: "unmapped" });
  assert.deepEqual(resolveApiRouteScopePolicy("PUT", "artifacts/share-1"), { kind: "unmapped" });
});

test("HTTP scope gate: diagnostics:read and read-only tokens get 403 on unauthorized routes while authorized calls succeed", async (t) => {
  const env = await setUp(t);
  const diag = await env.pairDevice("Diag client", ["diagnostics:read"]);
  const reader = await env.pairDevice("Read-only phone", ["orchestration:read"]);
  const full = await env.pairDevice("Full phone");

  const shareState = await env.controller.setArtifactShare({
    workspace: PROJECT,
    remote: false,
    taskId: "task-1",
    artifactId: ARTIFACT_ID,
    versionHash: VERSION_HASH,
    title: "Release notes",
    projectName: "app",
    kind: "markdown",
    access: "suggest",
    deviceIds: [diag.id, reader.id, full.id],
  });
  const shareId = shareState.artifactShares![0]!.id;
  const prKey = `${env.projectId}~9`;

  // diagnostics:read token must get 403 on source-control, limits, pull-requests, artifacts, suggestions and task routes.
  const diagDenied: Array<[string, string, unknown?]> = [
    ["GET", "/api/v1/limits"],
    ["GET", "/api/v1/pull-requests"],
    ["GET", `/api/v1/pull-requests/${prKey}`],
    ["GET", "/api/v1/artifacts"],
    ["GET", `/api/v1/artifacts/${shareId}`],
    ["POST", `/api/v1/artifacts/${shareId}/suggestions`, { baseVersion: VERSION_HASH, text: "forged" }],
    ["GET", "/api/v1/source-control/status"],
    ["POST", "/api/v1/source-control", { op: "pr-view", repository: "owner/repo", number: 7, originalLevel: "read" }],
    ["POST", "/api/v1/source-control", { op: "pr-comment", repository: "owner/repo", number: 7, body: "hi", originalLevel: "act" }],
    ["GET", "/api/v1/resources"],
    ["GET", "/api/v1/peer/threads"],
    ["GET", "/api/v1/peer/links"],
    ["POST", "/api/v1/peer/pairing-broker", { purpose: "peer-link", linkAccess: "read" }],
    ["GET", "/api/v1/tasks"],
    ["POST", "/api/v1/tasks", { projectId: env.projectId, prompt: "hello" }],
    ["POST", "/api/v1/tasks/task-1/actions", { action: "stop" }],
    ["POST", "/api/v1/uploads", { fileName: "a.txt", size: 4 }],
  ];
  for (const [method, path, body] of diagDenied) {
    const res = await env.api(method, path, diag.token, body);
    assert.equal(res.status, 403, `diagnostics:read must get 403 on ${method} ${path}, got ${res.status}`);
  }
  assert.equal(env.peerGhCalls.length, 0, "no peer gh call ran for diagnostics:read");
  assert.equal(env.prGhCalls.length, 0, "no pull-request gh call ran for diagnostics:read");
  assert.equal(env.artifactRequests.length, 0, "no artifact read ran for diagnostics:read");

  // diagnostics:read still succeeds on session and usage.
  assert.equal((await env.api("GET", "/api/v1/session", diag.token)).status, 200);
  assert.equal((await env.api("GET", "/api/v1/usage", diag.token)).status, 200);

  // Read-only token (orchestration:read) must get 403 on mutating POST routes and diagnostics-only routes.
  const readerDenied: Array<[string, string, unknown?]> = [
    ["POST", `/api/v1/artifacts/${shareId}/suggestions`, { baseVersion: VERSION_HASH, text: "blocked" }],
    ["POST", "/api/v1/source-control", { op: "pr-comment", repository: "owner/repo", number: 7, body: "blocked", originalLevel: "act" }],
    ["POST", "/api/v1/tasks", { projectId: env.projectId, prompt: "blocked" }],
    ["POST", "/api/v1/tasks/task-1/actions", { action: "stop" }],
    ["POST", "/api/v1/uploads", { fileName: "a.txt", size: 4 }],
    ["GET", "/api/v1/usage"],
  ];
  for (const [method, path, body] of readerDenied) {
    const res = await env.api(method, path, reader.token, body);
    assert.equal(res.status, 403, `read-only token must get 403 on ${method} ${path}, got ${res.status}`);
  }

  // Read-only token succeeds on read-only routes.
  assert.equal((await env.api("GET", "/api/v1/limits", reader.token)).status, 200);
  assert.equal((await env.api("GET", "/api/v1/pull-requests", reader.token)).status, 200);
  assert.equal((await env.api("GET", `/api/v1/pull-requests/${prKey}`, reader.token)).status, 200);
  assert.equal((await env.api("GET", "/api/v1/artifacts", reader.token)).status, 200);
  assert.equal((await env.api("GET", `/api/v1/artifacts/${shareId}`, reader.token)).status, 200);
  assert.equal((await env.api("GET", "/api/v1/resources", reader.token)).status, 200);

  // Full token succeeds on mutating suggestion route and reads; unmapped routes fail closed with 404.
  const suggested = await env.api("POST", `/api/v1/artifacts/${shareId}/suggestions`, full.token, {
    baseVersion: VERSION_HASH,
    text: "# Updated doc\n",
  });
  assert.equal(suggested.status, 200);
  assert.equal(suggested.body.outcome, "pending");
  assert.equal((await env.api("POST", "/api/v1/limits", full.token, {})).status, 404);
  assert.equal((await env.api("GET", "/api/v1/no-such-route", full.token)).status, 404);

  // Narrow token can still revoke itself via POST /api/v1/signout.
  assert.equal((await env.api("POST", "/api/v1/signout", diag.token, {})).status, 200);
  assert.equal((await env.api("GET", "/api/v1/session", diag.token)).status, 401);
});

test("peerSourceControl: rejects unlinked devices, disabled links, insufficient scopes, and forged originalLevel escalation; allows authorized links", async (t) => {
  const env = await setUp(t);
  const unlinkedFull = await env.pairDevice("Unlinked phone");
  const readLink = await env.pairLink("read", "read", "Read Peer");
  const limitedLink = await env.pairLink("limited", "limited", "Limited Peer");
  const fullLink = await env.pairLink("full", "full", "Full Peer");

  const viewBody = { op: "pr-view" as const, repository: "owner/repo", number: 7, originalLevel: "act" as const };
  const commentBody = { op: "pr-comment" as const, repository: "owner/repo", number: 7, body: "Escalated!", originalLevel: "act" as const };

  // 1. Unlinked device (even holding all 16 scopes including source-control:write) is denied 403 without running gh.
  const unlinkedView = await env.api("POST", "/api/v1/source-control", unlinkedFull.token, viewBody);
  assert.equal(unlinkedView.status, 403);
  assert.equal(unlinkedView.body.deniedCode, "not-linked");
  const unlinkedComment = await env.api("POST", "/api/v1/source-control", unlinkedFull.token, commentBody);
  assert.equal(unlinkedComment.status, 403);
  assert.equal(unlinkedComment.body.deniedCode, "not-linked");
  const unlinkedStatus = await env.api("GET", "/api/v1/source-control/status", unlinkedFull.token);
  assert.equal(unlinkedStatus.status, 403);
  assert.equal(unlinkedStatus.body.deniedCode, "not-linked");
  assert.equal(env.peerGhCalls.length, 0, "gh never ran for unlinked device");

  // 2. Read-only link cannot escalate to mutating pr-comment by forging originalLevel: "act" (both via HTTP and direct controller call).
  const readCommentHttp = await env.api("POST", "/api/v1/source-control", readLink.token, commentBody);
  assert.equal(readCommentHttp.status, 403);
  const readCommentDirect = await env.controller.peerSourceControl!(commentBody, { id: readLink.id, name: readLink.name });
  assert.equal(readCommentDirect.outcome, "refused");
  assert.equal(readCommentDirect.deniedCode, "insufficient-scope");
  assert.equal(env.peerGhCalls.length, 0, "gh never ran for read link comment");

  // 3. Limited link cannot escalate to mutating pr-comment by forging originalLevel: "act".
  const limitedCommentHttp = await env.api("POST", "/api/v1/source-control", limitedLink.token, commentBody);
  assert.equal(limitedCommentHttp.status, 403);
  const limitedCommentDirect = await env.controller.peerSourceControl!(commentBody, { id: limitedLink.id, name: limitedLink.name });
  assert.equal(limitedCommentDirect.outcome, "refused");
  assert.equal(limitedCommentDirect.deniedCode, "insufficient-scope");
  assert.equal(env.peerGhCalls.length, 0, "gh never ran for limited link comment");

  // 4. Read and limited links can perform read-only pr-view while links are enabled and host shares >= read.
  const readView = await env.api("POST", "/api/v1/source-control", readLink.token, { ...viewBody, originalLevel: "read" });
  assert.equal(readView.status, 200);
  assert.equal(readView.body.outcome, "done");
  const limitedView = await env.api("POST", "/api/v1/source-control", limitedLink.token, { ...viewBody, originalLevel: "read" });
  assert.equal(limitedView.status, 200);
  assert.equal(limitedView.body.outcome, "done");

  // 5. Disabled links on host denies even a full link with 403 before running gh.
  env.hostLabs.on = false;
  const callsBeforeDisabled = env.peerGhCalls.length;
  const disabledView = await env.api("POST", "/api/v1/source-control", fullLink.token, viewBody);
  assert.equal(disabledView.status, 403);
  assert.equal(disabledView.body.deniedCode, "links-disabled");
  const disabledComment = await env.api("POST", "/api/v1/source-control", fullLink.token, commentBody);
  assert.equal(disabledComment.status, 403);
  assert.equal(disabledComment.body.deniedCode, "links-disabled");
  const disabledStatus = await env.api("GET", "/api/v1/source-control/status", fullLink.token);
  assert.equal(disabledStatus.status, 403);
  assert.equal(disabledStatus.body.deniedCode, "links-disabled");
  assert.equal(env.peerGhCalls.length, callsBeforeDisabled, "gh never ran while links were disabled");

  // 6. Re-enable links: full link succeeds on status, pr-view and pr-comment.
  env.hostLabs.on = true;
  const okStatus = await env.api("GET", "/api/v1/source-control/status", fullLink.token);
  assert.equal(okStatus.status, 200);
  assert.equal(okStatus.body.level, "act");
  const okView = await env.api("POST", "/api/v1/source-control", fullLink.token, viewBody);
  assert.equal(okView.status, 200);
  assert.equal(okView.body.outcome, "done");
  const okComment = await env.api("POST", "/api/v1/source-control", fullLink.token, commentBody);
  assert.equal(okComment.status, 200);
  assert.equal(okComment.body.outcome, "done");

  // 7. Defense-in-depth in createGhSourceControl.run(): enforces host sharing level directly.
  const callsBeforeDirect = env.peerGhCalls.length;
  env.hostShare.level = "off";
  assert.equal((await env.sourceControl.run(viewBody)).outcome, "refused");
  assert.equal((await env.sourceControl.run(commentBody)).outcome, "refused");
  env.hostShare.level = "read";
  assert.equal((await env.sourceControl.run(commentBody)).outcome, "refused");
  assert.equal(env.peerGhCalls.length, callsBeforeDirect, "gh never ran when sourceControl.run refused by share level");
  assert.equal((await env.sourceControl.run(viewBody)).outcome, "done");
});
