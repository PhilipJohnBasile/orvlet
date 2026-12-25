import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { remoteControlActionRequestSchema } from "@orvlet/shared";
import { issueDeviceToken } from "../src/main/remoteControl/remoteControlAuth.js";
import type { PhoneRouteContext } from "../src/main/remoteControl/remoteControlPhoneRoutes.js";
import { createPhoneSchedulesHandler } from "../src/main/remoteControl/remoteControlPhoneSchedules.js";
import { createPhoneSettingsHandler } from "../src/main/remoteControl/remoteControlPhoneSettings.js";
import { pkceS256, RemoteMcpOAuth } from "../src/main/remoteMcp/remoteMcpOAuth.js";
import { createRemoteMcpRouter } from "../src/main/remoteMcp/remoteMcpRouter.js";

test("OAuth refuses broader scope at registration, approval, exchange and refresh", async (t) => {
  const oauth = new RemoteMcpOAuth({ now: Date.now, persist: async () => {} }, null);
  const device = issueDeviceToken();
  const scopes = ["access:write"];
  let bound = false;
  const router = createRemoteMcpRouter({
    oauth: () => oauth, version: "test",
    devices: () => [{ id: device.deviceId, tokenHash: device.tokenHash, name: "Phone", lastSeenAt: null, pairedAt: 1, scopes, ...(bound ? { dpop: { jkt: "z".repeat(32), expiresAt: 1, maxExpiresAt: 2 } } : {}) }],
    isAuthLocked: () => false, recordAuthFailure: () => {},
    spendPairingCode: async () => ({ ok: true, scopes }),
    bridge: async () => assert.fail("No bridge dispatch expected"),
  });
  const server = createServer((req, res) => {
    void router.handle(req, res, new URL(req.url!, "https://localhost"), "127.0.0.1", "localhost");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { oauth.abortAll(); server.close(); server.closeAllConnections(); });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const redirect = "http://127.0.0.1:7373/callback";
  const resource = "https://localhost/mcp";
  assert.equal(oauth.register({ redirect_uris: [redirect], scope: "admin" }).ok, false);
  const client = oauth.register({ redirect_uris: [redirect] });
  assert.ok(client.ok);
  for (const proof of ["session", "code", "bound-session"]) {
    if (proof === "bound-session") {
      scopes.push("orchestration:read");
      bound = true;
    }
    const grant = oauth.authorize({
      client_id: client.client.clientId, redirect_uri: redirect, scope: "mcp", state: null, response_type: "code",
      resource, code_challenge_method: "S256", code_challenge: pkceS256("a".repeat(64)),
    }, resource);
    assert.equal(grant.kind, "approval");
    const response = await fetch(base + "/oauth/approve", {
      method: "POST", headers: { origin: "https://localhost", "content-type": "application/json", authorization: "Bearer " + device.token },
      body: JSON.stringify({ requestId: grant.pending.requestId, decision: "approve", ...(proof === "code" ? { pairingCode: "test" } : {}) }),
    });
    assert.equal(response.status, 403);
  }
  for (const grantType of ["authorization_code", "refresh_token"]) {
    const response = await fetch(base + "/oauth/token", {
      method: "POST", body: new URLSearchParams({ grant_type: grantType, scope: "mcp providers:manage" }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "invalid_scope");
  }
  const req = request(base + "/oauth/register", {
    method: "POST", headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
  });
  const response = once(req, "response");
  req.setTimeout(3000, () => req.destroy(new Error("Expected 413 before end of request")));
  req.write(Buffer.alloc(16 * 1024 + 1));
  const [res] = await response;
  assert.equal(res.statusCode, 413);
  res.resume();
  req.destroy();
});

test("secret-reference answers cannot enter the paired-device action protocol", () => {
  const plain = { action: "answer", interactionId: "question", text: "yes" };
  assert.equal(remoteControlActionRequestSchema.safeParse(plain).success, true);
  assert.equal(remoteControlActionRequestSchema.safeParse({ ...plain, secretReferences: { value: "ref" } }).success, false);
});

test("settings and schedule writes refuse callers without task-operation authority", async () => {
  const forbidden = async () => assert.fail("Mutation reached the backend");
  const settings = createPhoneSettingsHandler({ read: forbidden, update: forbidden, diagnostics: forbidden, lockedKeys: forbidden });
  const schedules = createPhoneSchedulesHandler({ projects: () => assert.fail(), models: () => [], request: forbidden });
  const context: PhoneRouteContext = {
    method: "POST", path: "phone/settings", signal: new AbortController().signal, url: new URL("https://localhost"),
    device: { id: "phone", tokenHash: "a".repeat(64), name: "Phone", lastSeenAt: null, pairedAt: 1,
      scopes: ["settings:write"], phoneAccess: { settings: true, schedules: true, workspace: false, answerQuestions: false } },
    readBody: forbidden, readJson: forbidden,
  };
  for (const key of ["projectScripts", "worktreeLayout"]) {
    assert.equal((await settings({ ...context, readJson: async () => ({ key, value: {} }) }))?.status, 404);
  }
  const legacy = { ...context.device };
  delete legacy.scopes;
  for (const method of ["POST", "DELETE"]) {
    for (const device of [context.device, legacy]) {
      assert.equal((await schedules({ ...context, method, device, path: "phone/schedules/id" }))?.status, 403);
    }
  }
});

test("remote bridge admits only grant-authorized methods", async () => {
  const { admitsRemoteBridgeMethod } = await import("../src/main/mcpBridge/remoteBridgeAdmission.js");
  for (const mode of [null, "read", "supervised", "full"] as const) {
    for (const method of ["remote.pair", "secrets.request", "projects.update", "toString"]) {
      assert.equal(admitsRemoteBridgeMethod(method, mode), false);
    }
    assert.equal(admitsRemoteBridgeMethod("automations.manage", mode), mode === "full");
    assert.equal(admitsRemoteBridgeMethod("tasks.send", mode, true), mode === "full");
    assert.equal(admitsRemoteBridgeMethod("tasks.send", mode), mode === "supervised" || mode === "full");
  }
});

test("a downgrade during task lookup stops the pending write at bridge dispatch", async () => {
  const { handleRemoteMcpRpc } = await import("../src/main/remoteMcp/remoteMcpTools.js");
  let mode: "full" | "read" = "full";
  const calls: string[] = [];
  const result = await handleRemoteMcpRpc({
    message: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "interrupt_task", arguments: { task_id: "task" } } },
    access: { get: () => ({ mode, workspaces: ["project"], launched: [] }), batches: new Map(), recordLaunched: async () => {} },
    bridge: async (method) => {
      calls.push(method);
      mode = "read";
      return { tasks: [{ taskId: "task", title: "Task", workspace: "project", project: "Project", remote: false, status: "running", since: 1 }] };
    },
    signal: new AbortController().signal, stillLive: () => true, clientName: "Client", version: "test",
  });
  assert.equal(result.kind, "response");
  assert.match(JSON.stringify(result), /no longer has permission/);
  assert.deepEqual(calls, ["tasks.list"]);
});
