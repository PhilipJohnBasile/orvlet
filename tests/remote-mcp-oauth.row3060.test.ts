// Run with: pnpm exec tsx --test tests/remote-mcp-oauth.row3060.test.ts
// specs/remote-mcp-oauth.md (row 3060): stateless public registration, PKCE S256, exact redirects,
// approval with a fresh pairing code or an access:write browser session, one-time request ids and
// codes, refresh rotation, the 30-day grant, immediate revocation and sealed persistence. Everything
// runs on disposable temp state over loopback HTTPS; no external network, no real credentials.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpsServer, request as httpsRequest, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity } from "node:tls";
import test, { type TestContext } from "node:test";
import { ENVIRONMENT_SCOPES } from "../packages/shared/src/peer-environments.ts";
import { issueDeviceToken, RemoteControlPairing, RemoteControlRateLimiter } from "../packages/desktop/src/main/remoteControl/remoteControlAuth.ts";
import { createRemoteControlCertificate } from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";
import { checkRemoteControlRequestHeaders } from "../packages/desktop/src/main/remoteControl/remoteControlNetwork.ts";
import type { RemoteDeviceRecord } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import {
  REMOTE_MCP_GRANT_TTL_MS,
  REMOTE_MCP_ACCESS_TOKEN_TTL_MS,
  normalizeRemoteMcpClientName,
  validateRemoteMcpRedirectUri,
} from "../packages/desktop/src/main/remoteMcp/remoteMcpOAuth.ts";
import { createRemoteMcpService, type RemoteMcpService } from "../packages/desktop/src/main/remoteMcp/remoteMcpService.ts";
import { escapeHtml } from "../packages/desktop/src/main/remoteMcp/remoteMcpRouter.ts";
import type { McpBridgeMethod } from "../packages/shared/src/mcp-bridge.ts";

const certificate = await createRemoteControlCertificate("127.0.0.1");
const PAIRING_CODE = "ABCDEFGH";

const fakeEncryption = {
  encrypt: async (plaintext: string) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
  decrypt: async (ciphertext: string) => {
    if (!ciphertext.startsWith("sealed:")) throw new Error("not sealed");
    return Buffer.from(ciphertext.slice("sealed:".length), "base64").toString();
  },
};

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: Record<string, unknown>;
}

interface Env {
  port: number;
  host: string;
  issuer: string;
  filePath: string;
  service: RemoteMcpService;
  clock: { now: number };
  pairing: RemoteControlPairing;
  devices: RemoteDeviceRecord[];
  writerToken: string;
  readerToken: string;
  bridgeCalls: Array<{ method: McpBridgeMethod; client: string }>;
  hang: { release: (() => void) | null; started: Promise<void> | null; startedResolve: (() => void) | null; aborted: boolean };
  close(): Promise<void>;
}

async function setup(t: TestContext, options: { filePath?: string; port?: number } = {}): Promise<Env> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-remote-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = options.filePath ?? join(dir, "remote-mcp-grants.json");
  const clock = { now: 1_800_000_000_000 };
  const pairing = new RemoteControlPairing(() => PAIRING_CODE);
  const limiter = new RemoteControlRateLimiter();
  const writer = issueDeviceToken();
  const reader = issueDeviceToken();
  const devices: RemoteDeviceRecord[] = [
    { id: writer.deviceId, name: "Owner's phone", tokenHash: writer.tokenHash, pairedAt: 1, lastSeenAt: 1, scopes: [...ENVIRONMENT_SCOPES] },
    { id: reader.deviceId, name: "Read-only tablet", tokenHash: reader.tokenHash, pairedAt: 1, lastSeenAt: 1, scopes: ["orchestration:read"] },
  ] as RemoteDeviceRecord[];
  const bridgeCalls: Env["bridgeCalls"] = [];
  const hang: Env["hang"] = { release: null, started: null, startedResolve: null, aborted: false };
  const service = createRemoteMcpService({
    filePath,
    encryption: fakeEncryption,
    now: () => clock.now,
    devices: () => devices,
    isAuthLocked: (source) => limiter.isAuthLocked(source, clock.now),
    recordAuthFailure: (source) => limiter.recordAuthFailure(source, clock.now),
    spendPairingCode: async (code, source) => pairing.attempt(code, source, clock.now),
    version: "test",
    bridge: async (method, params, client, signal) => {
      bridgeCalls.push({ method, client: client.name });
      if (method === "workspaces.list") return { workspaces: [{ name: "Demo", workspace: "/tmp/demo", remote: false, noProject: false }] };
      if (method === "models.list") return { models: [] };
      if (method === "tasks.list") {
        if (hang.startedResolve) {
          hang.startedResolve();
          await new Promise<void>((resolve, reject) => {
            hang.release = resolve;
            signal.addEventListener("abort", () => {
              hang.aborted = true;
              reject(new Error("aborted"));
            });
          });
        }
        return { tasks: [] };
      }
      throw { error: { code: "not_found", message: "No open Orvlet window has this task." } };
    },
  });
  await service.start();
  let host = "";
  const server: Server = createHttpsServer({ key: certificate.privateKeyPem, cert: certificate.certificatePem }, (request: IncomingMessage, response: ServerResponse) => {
    // Mirrors the listener's own checks before the router (see the shared wiring request).
    const headers = checkRemoteControlRequestHeaders({
      expectedHost: host,
      host: request.headers.host,
      origin: request.headers.origin,
      secFetchSite: request.headers["sec-fetch-site"] as string | undefined,
      method: request.method,
      path: (request.url ?? "/").split(/[?#]/u, 1)[0],
      secFetchMode: request.headers["sec-fetch-mode"] as string | undefined,
      secFetchDest: request.headers["sec-fetch-dest"] as string | undefined,
    });
    if (!headers.ok) {
      response.writeHead(headers.status).end();
      return;
    }
    const url = new URL(request.url ?? "/", `https://${host}`);
    void service.router.handle(request, response, url, request.socket.remoteAddress ?? "unknown", host).then((handled) => {
      if (!handled) response.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  host = `127.0.0.1:${port}`;
  const env: Env = {
    port,
    host,
    issuer: `https://${host}`,
    filePath,
    service,
    clock,
    pairing,
    devices,
    writerToken: writer.token,
    readerToken: reader.token,
    bridgeCalls,
    hang,
    close: () =>
      new Promise<void>((resolve) => {
        service.stop();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  t.after(() => env.close());
  return env;
}

function call(
  env: Env,
  options: { method?: string; path: string; headers?: Record<string, string>; json?: unknown; form?: Record<string, string> },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload =
      options.json !== undefined ? JSON.stringify(options.json) : options.form !== undefined ? new URLSearchParams(options.form).toString() : undefined;
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port: env.port,
        method: options.method ?? (payload === undefined ? "GET" : "POST"),
        path: options.path,
        ca: certificate.certificatePem,
        checkServerIdentity: (_host, cert) => checkServerIdentity("127.0.0.1", cert),
        headers: {
          host: env.host,
          ...(options.json !== undefined ? { "content-type": "application/json" } : {}),
          ...(options.form !== undefined ? { "content-type": "application/x-www-form-urlencoded" } : {}),
          ...options.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            json = {};
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json });
        });
      },
    );
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

const LOOPBACK_REDIRECT = "http://127.0.0.1:33418/callback";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function register(env: Env, body: Record<string, unknown> = { redirect_uris: [LOOPBACK_REDIRECT], client_name: "Test Client" }): Promise<Reply> {
  return call(env, { path: "/oauth/register", json: body });
}

async function openApproval(env: Env, clientId: string, challenge: string, extra: Record<string, string> = {}): Promise<{ reply: Reply; requestId: string | null }> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: LOOPBACK_REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: `${env.issuer}/mcp`,
    ...extra,
  });
  const reply = await call(env, { path: `/oauth/authorize?${query.toString()}` });
  const match = /data-request-id="([A-Za-z0-9_-]{43})"/u.exec(reply.text);
  return { reply, requestId: match?.[1] ?? null };
}

function approve(env: Env, requestId: string, proof: { code?: string; token?: string }, decision: "approve" | "deny" = "approve"): Promise<Reply> {
  return call(env, {
    path: "/oauth/approve",
    headers: { origin: env.issuer, ...(proof.token ? { authorization: `Bearer ${proof.token}` } : {}) },
    json: { requestId, decision, ...(proof.code ? { pairingCode: proof.code } : {}) },
  });
}

function codeFrom(reply: Reply): string {
  const redirect = new URL(String(reply.json.redirectTo));
  assert.equal(`${redirect.origin}${redirect.pathname}`, LOOPBACK_REDIRECT);
  assert.equal(redirect.searchParams.get("state"), "xyz");
  return redirect.searchParams.get("code") ?? "";
}

function exchange(env: Env, clientId: string, code: string, verifier: string): Promise<Reply> {
  return call(env, {
    path: "/oauth/token",
    form: { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: LOOPBACK_REDIRECT, code_verifier: verifier, resource: `${env.issuer}/mcp` },
  });
}

function mcp(env: Env, token: string | null, message: unknown): Promise<Reply> {
  return call(env, { path: "/mcp", json: message, headers: token ? { authorization: `Bearer ${token}` } : {} });
}

/** Registration → approval with a fresh pairing code → token exchange. */
async function approvedClient(env: Env): Promise<{ clientId: string; access: string; refresh: string }> {
  const registered = await register(env);
  const clientId = String(registered.json.client_id);
  const { verifier, challenge } = pkce();
  env.pairing.start(env.clock.now);
  const { requestId } = await openApproval(env, clientId, challenge);
  const approved = await approve(env, requestId!, { code: PAIRING_CODE });
  assert.equal(approved.status, 200, approved.text);
  const tokens = await exchange(env, clientId, codeFrom(approved), verifier);
  assert.equal(tokens.status, 200, tokens.text);
  return { clientId, access: String(tokens.json.access_token), refresh: String(tokens.json.refresh_token) };
}

test("metadata: protected resource and authorization server, S256 only, public clients only", async (t) => {
  const env = await setup(t);
  const resource = await call(env, { path: "/.well-known/oauth-protected-resource/mcp" });
  assert.equal(resource.status, 200);
  assert.equal(resource.json.resource, `${env.issuer}/mcp`);
  assert.deepEqual(resource.json.authorization_servers, [env.issuer]);
  const server = await call(env, { path: "/.well-known/oauth-authorization-server" });
  assert.equal(server.json.issuer, env.issuer);
  assert.deepEqual(server.json.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(server.json.token_endpoint_auth_methods_supported, ["none"]);
  const unauthorized = await mcp(env, null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(unauthorized.status, 401);
  assert.match(String(unauthorized.headers["www-authenticate"]), new RegExp(`resource_metadata="${env.issuer}/\\.well-known/oauth-protected-resource/mcp"`, "u"));
  assert.equal(server.headers["cache-control"], "no-store");
});

test("registration: stateless, no client secret, redirects validated, tampered ids unknown", async (t) => {
  const env = await setup(t);
  const registered = await register(env, {
    redirect_uris: [LOOPBACK_REDIRECT, "https://client.example/cb"],
    client_name: "Test\u0007 Client",
    token_endpoint_auth_method: "client_secret_basic",
  });
  assert.equal(registered.status, 201, registered.text);
  assert.equal(registered.json.token_endpoint_auth_method, "none");
  assert.equal("client_secret" in registered.json, false);
  assert.equal(registered.json.client_name, "Test Client");
  // Nothing about the client is stored.
  const stored = await readFile(env.filePath, "utf8");
  assert.equal(stored.includes("Test Client"), false);
  const sealed = JSON.parse(await fakeEncryption.decrypt((JSON.parse(stored) as { sealed: string }).sealed)) as { grants: unknown[] };
  assert.deepEqual(sealed.grants, []);

  for (const bad of ["myapp://callback", "http://192.168.1.5:8080/cb", "https://client.example/cb#frag", "https://user:pw@client.example/cb", "http://127.0.0.1/cb", "javascript:alert(1)"]) {
    const refused = await register(env, { redirect_uris: [bad] });
    assert.equal(refused.status, 400, bad);
    assert.equal(refused.json.error, "invalid_redirect_uri", bad);
  }
  assert.equal((await register(env, { redirect_uris: [LOOPBACK_REDIRECT], grant_types: ["client_credentials"] })).status, 400);

  // A tampered client id (edited payload) is unknown and is never redirected to.
  const clientId = String(registered.json.client_id);
  const [prefix, payload, mac] = clientId.split(".");
  const edited = JSON.parse(Buffer.from(payload!, "base64url").toString()) as { r: string[] };
  edited.r = ["https://attacker.example/cb"];
  const forged = `${prefix}.${Buffer.from(JSON.stringify(edited)).toString("base64url")}.${mac}`;
  const query = new URLSearchParams({ response_type: "code", client_id: forged, redirect_uri: "https://attacker.example/cb", code_challenge: pkce().challenge, code_challenge_method: "S256" });
  const page = await call(env, { path: `/oauth/authorize?${query.toString()}` });
  assert.equal(page.status, 400);
  assert.equal(page.headers.location, undefined);
});

test("authorize: exact redirect match, S256 required, errors never redirect to an unregistered host", async (t) => {
  const env = await setup(t);
  const clientId = String((await register(env)).json.client_id);
  const { challenge } = pkce();
  for (const other of ["http://127.0.0.1:33419/callback", "http://127.0.0.1:33418/callback/", "http://localhost:33418/callback", "http://127.0.0.1:33418/Callback"]) {
    const { reply, requestId } = await openApproval(env, clientId, challenge, { redirect_uri: other });
    assert.equal(reply.status, 400, other);
    assert.equal(reply.headers.location, undefined, other);
    assert.equal(requestId, null);
  }
  const plain = await openApproval(env, clientId, challenge, { code_challenge_method: "plain" });
  assert.equal(plain.reply.status, 302);
  const location = new URL(String(plain.reply.headers.location));
  assert.equal(location.searchParams.get("error"), "invalid_request");
  assert.equal(location.searchParams.get("state"), "xyz");
  assert.equal((await openApproval(env, clientId, challenge, { resource: "https://other.example/mcp" })).reply.status, 302);
  const ok = await openApproval(env, clientId, challenge);
  assert.equal(ok.reply.status, 200);
  assert.match(String(ok.reply.headers["content-security-policy"]), /script-src 'self'/u);
});

test("approval page names the client (escaped) and the exact host its access returns to", async (t) => {
  const env = await setup(t);
  const hostile = `<img src=x onerror="alert(1)">"Evil'</script>`;
  const clientId = String((await register(env, { redirect_uris: [LOOPBACK_REDIRECT], client_name: hostile })).json.client_id);
  const { reply } = await openApproval(env, clientId, pkce().challenge);
  assert.equal(reply.text.includes("<img"), false);
  assert.equal(reply.text.includes("</script>\""), false);
  assert.ok(reply.text.includes(escapeHtml(normalizeRemoteMcpClientName(hostile))));
  assert.match(reply.text, /data-testid="return-origin">http:\/\/127\.0\.0\.1:33418</u);
  assert.match(reply.text, /calls itself/u);
});

test("approval needs a fresh pairing code or an access:write session, and spends a one-time request", async (t) => {
  const env = await setup(t);
  const clientId = String((await register(env)).json.client_id);

  // No proof at all: refused (and the request is spent).
  let opened = await openApproval(env, clientId, pkce().challenge);
  let answer = await approve(env, opened.requestId!, {});
  assert.equal(answer.status, 403);
  assert.equal((await approve(env, opened.requestId!, { token: env.writerToken })).status, 410, "a spent request id cannot be reused");

  // A session without access:write: refused.
  opened = await openApproval(env, clientId, pkce().challenge);
  answer = await approve(env, opened.requestId!, { token: env.readerToken });
  assert.equal(answer.status, 403);
  assert.match(String(answer.json.error_description), /access:write/u);

  // A pairing code when no pairing session is open: refused.
  opened = await openApproval(env, clientId, pkce().challenge);
  assert.equal((await approve(env, opened.requestId!, { code: PAIRING_CODE })).status, 403);

  // A pairing session opened without access:write cannot approve; a link session cannot either.
  env.pairing.start(env.clock.now, ["orchestration:read"]);
  opened = await openApproval(env, clientId, pkce().challenge);
  assert.equal((await approve(env, opened.requestId!, { code: PAIRING_CODE })).status, 403);
  env.pairing.start(env.clock.now, undefined, "full");
  opened = await openApproval(env, clientId, pkce().challenge);
  assert.equal((await approve(env, opened.requestId!, { code: PAIRING_CODE })).status, 403);

  // A fresh pairing code approves, and is single use.
  env.pairing.start(env.clock.now);
  opened = await openApproval(env, clientId, pkce().challenge);
  assert.equal((await approve(env, opened.requestId!, { code: PAIRING_CODE })).status, 200);
  opened = await openApproval(env, clientId, pkce().challenge);
  assert.equal((await approve(env, opened.requestId!, { code: PAIRING_CODE })).status, 403, "the code was spent");

  // A paired browser with access:write approves without a code.
  opened = await openApproval(env, clientId, pkce().challenge);
  answer = await approve(env, opened.requestId!, { token: env.writerToken });
  assert.equal(answer.status, 200);
  const grants = env.service.listGrants();
  assert.equal(grants.length, 2);
  assert.deepEqual(grants.map((grant) => grant.approvedBy).sort((a, b) => a.kind.localeCompare(b.kind)), [
    { kind: "browserSession", deviceName: "Owner's phone" },
    { kind: "pairingCode" },
  ]);
  assert.ok(grants.every((grant) => grant.returnOrigin === "http://127.0.0.1:33418"));

  // An expired pairing code (fresh means within its 5 minutes) is refused.
  env.pairing.start(env.clock.now);
  env.clock.now += 5 * 60_000 + 1;
  opened = await openApproval(env, clientId, pkce().challenge);
  assert.equal((await approve(env, opened.requestId!, { code: PAIRING_CODE })).status, 403);

  // Deny returns access_denied to the exact redirect.
  opened = await openApproval(env, clientId, pkce().challenge);
  answer = await approve(env, opened.requestId!, {}, "deny");
  const denied = new URL(String(answer.json.redirectTo));
  assert.equal(denied.searchParams.get("error"), "access_denied");
  assert.equal(denied.searchParams.get("code"), null);

  // Approval from another origin is refused by the listener's Origin check.
  opened = await openApproval(env, clientId, pkce().challenge);
  const crossSite = await call(env, { path: "/oauth/approve", headers: { origin: "https://evil.example" }, json: { requestId: opened.requestId, decision: "approve" } });
  assert.equal(crossSite.status, 403);
});

test("concurrent answers with the same request id: exactly one approval", async (t) => {
  const env = await setup(t);
  const clientId = String((await register(env)).json.client_id);
  const { requestId } = await openApproval(env, clientId, pkce().challenge);
  const answers = await Promise.all(Array.from({ length: 6 }, () => approve(env, requestId!, { token: env.writerToken })));
  assert.equal(answers.filter((answer) => answer.status === 200).length, 1);
  assert.equal(env.service.listGrants().length, 1);
});

test("tokens: PKCE verified, single-use code (replay revokes), concurrent exchange yields one", async (t) => {
  const env = await setup(t);
  const clientId = String((await register(env)).json.client_id);

  // Wrong verifier: refused, and the code is gone.
  let { verifier, challenge } = pkce();
  env.pairing.start(env.clock.now);
  let opened = await openApproval(env, clientId, challenge);
  let code = codeFrom(await approve(env, opened.requestId!, { code: PAIRING_CODE }));
  assert.equal((await exchange(env, clientId, code, pkce().verifier)).json.error, "invalid_grant");
  assert.equal((await exchange(env, clientId, code, verifier)).json.error, "invalid_grant");

  // A client secret is never accepted.
  ({ verifier, challenge } = pkce());
  opened = await openApproval(env, clientId, challenge);
  code = codeFrom(await approve(env, opened.requestId!, { token: env.writerToken }));
  const withSecret = await call(env, {
    path: "/oauth/token",
    headers: { authorization: `Basic ${Buffer.from(`${clientId}:secret`).toString("base64")}` },
    form: { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: LOOPBACK_REDIRECT, code_verifier: verifier },
  });
  assert.equal(withSecret.status, 401);

  // Concurrent exchange of one code: exactly one success; the replay then revokes that grant.
  ({ verifier, challenge } = pkce());
  opened = await openApproval(env, clientId, challenge);
  code = codeFrom(await approve(env, opened.requestId!, { token: env.writerToken }));
  const replies = await Promise.all(Array.from({ length: 5 }, () => exchange(env, clientId, code, verifier)));
  const winners = replies.filter((reply) => reply.status === 200);
  assert.equal(winners.length, 1);
  const access = String(winners[0]!.json.access_token);
  // The losers presented a spent code: the grant it produced is revoked at once.
  const after = await mcp(env, access, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(after.status, 401, "a replayed code ends its grant");

  // Redirect URI must match exactly at the token endpoint too.
  ({ verifier, challenge } = pkce());
  opened = await openApproval(env, clientId, challenge);
  code = codeFrom(await approve(env, opened.requestId!, { token: env.writerToken }));
  const mismatch = await call(env, {
    path: "/oauth/token",
    form: { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: "http://127.0.0.1:33418/other", code_verifier: verifier },
  });
  assert.equal(mismatch.json.error, "invalid_grant");

  // An expired code (60 s) is refused.
  ({ verifier, challenge } = pkce());
  opened = await openApproval(env, clientId, challenge);
  code = codeFrom(await approve(env, opened.requestId!, { token: env.writerToken }));
  env.clock.now += 61_000;
  assert.equal((await exchange(env, clientId, code, verifier)).json.error, "invalid_grant");
});

test("/mcp: read-only tools through the bridge with the client named; stateless JSON answers", async (t) => {
  const env = await setup(t);
  const { access } = await approvedClient(env);
  const init = await call(env, {
    path: "/mcp",
    headers: { authorization: `Bearer ${access}` },
    json: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } },
  });
  assert.equal(init.status, 200);
  assert.equal((init.json.result as { protocolVersion: string }).protocolVersion, "2025-06-18");
  assert.equal((await mcp(env, access, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const list = await mcp(env, access, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = (list.json.result as { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> }).tools;
  assert.deepEqual(tools.map((tool) => tool.name), ["list_workspaces", "list_tasks", "get_task", "read_transcript", "list_models", "wait_for_task"]);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
  const called = await mcp(env, access, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_workspaces", arguments: {} } });
  assert.equal(((called.json.result as { structuredContent: { workspaces: unknown[] } }).structuredContent.workspaces).length, 1);
  assert.equal(env.bridgeCalls.at(-1)?.client, "Remote MCP client “Test Client”");
  const notFound = await mcp(env, access, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_task", arguments: { task_id: "nope" } } });
  assert.equal((notFound.json.result as { isError: boolean }).isError, true);
  const callsBeforeWrite = env.bridgeCalls.length;
  const write = await mcp(env, access, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "start_task", arguments: { workspace: "/tmp/demo", prompt: "x" } } });
  const writeResult = write.json.result as { isError: boolean; content?: Array<{ text?: string }> };
  assert.equal(writeResult.isError, true, "write tools are refused as an MCP tool error");
  assert.match(writeResult.content?.[0]?.text ?? "", /read-only access.*start_task/u);
  assert.equal(env.bridgeCalls.length, callsBeforeWrite, "refused write tool never reaches the bridge");
  assert.equal((await call(env, { path: "/mcp", headers: { authorization: `Bearer ${access}` } })).status, 405);
  assert.equal((await call(env, { path: `/mcp?access_token=${access}`, json: { jsonrpc: "2.0", id: 1, method: "ping" } })).status, 400);
  assert.equal(
    (await call(env, { path: "/mcp", headers: { authorization: `Bearer ${access}`, "mcp-protocol-version": "1999-01-01" }, json: { jsonrpc: "2.0", id: 1, method: "ping" } })).status,
    400,
  );
});

test("refresh rotates; a rotated refresh token coming back ends the grant", async (t) => {
  const env = await setup(t);
  const { clientId, refresh } = await approvedClient(env);
  const rotated = await call(env, { path: "/oauth/token", form: { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId } });
  assert.equal(rotated.status, 200);
  const nextAccess = String(rotated.json.access_token);
  assert.equal((await mcp(env, nextAccess, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200);
  const reuse = await call(env, { path: "/oauth/token", form: { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId } });
  assert.equal(reuse.json.error, "invalid_grant");
  assert.equal((await mcp(env, nextAccess, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401, "reuse revoked the grant");
  assert.equal(env.service.listGrants().length, 0);
});

test("access tokens expire after an hour; the grant expires after 30 days and must be approved again", async (t) => {
  const env = await setup(t);
  const { clientId, access, refresh } = await approvedClient(env);
  env.clock.now += REMOTE_MCP_ACCESS_TOKEN_TTL_MS + 1;
  assert.equal((await mcp(env, access, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  const refreshed = await call(env, { path: "/oauth/token", form: { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId } });
  assert.equal(refreshed.status, 200);
  const stale = String(refreshed.json.refresh_token);
  env.clock.now += REMOTE_MCP_GRANT_TTL_MS;
  assert.equal((await mcp(env, String(refreshed.json.access_token), { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  const expired = await call(env, { path: "/oauth/token", form: { grant_type: "refresh_token", refresh_token: stale, client_id: clientId } });
  assert.equal(expired.json.error, "invalid_grant");
  assert.equal(env.service.listGrants().length, 0);
  // Approving again works and creates a new 30-day grant.
  const again = await approvedClient(env);
  assert.equal((await mcp(env, again.access, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200);
  const [grant] = env.service.listGrants();
  assert.equal(grant!.expiresAt - grant!.approvedAt, REMOTE_MCP_GRANT_TTL_MS);
});

test("revoke takes effect immediately, including an in-flight call", async (t) => {
  const env = await setup(t);
  const { access } = await approvedClient(env);
  env.hang.started = new Promise<void>((resolve) => {
    env.hang.startedResolve = resolve;
  });
  const inFlight = mcp(env, access, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_tasks", arguments: {} } });
  await env.hang.started;
  const [grant] = env.service.listGrants();
  assert.equal(await env.service.revoke(grant!.grantId), true);
  const reply = await inFlight;
  assert.equal(reply.status, 401);
  assert.equal(env.hang.aborted, true, "the bridge call was aborted");
  assert.equal((await mcp(env, access, { jsonrpc: "2.0", id: 8, method: "ping" })).status, 401);
  assert.equal(env.service.listGrants().length, 0);
  // RFC 7009 revocation by the client itself ends its grant too.
  const second = await approvedClient(env);
  assert.equal((await call(env, { path: "/oauth/revoke", form: { token: second.refresh } })).status, 200);
  assert.equal((await mcp(env, second.access, { jsonrpc: "2.0", id: 9, method: "ping" })).status, 401);
});

test("persistence: sealed, token hashes only, restored after restart; an unreadable file is never overwritten", async (t) => {
  const env = await setup(t);
  const { access, refresh } = await approvedClient(env);
  const raw = await readFile(env.filePath, "utf8");
  assert.equal(raw.includes(access), false);
  assert.equal(raw.includes(refresh), false);
  assert.equal(raw.includes("Test Client"), false, "the file is sealed");
  const plain = await fakeEncryption.decrypt((JSON.parse(raw) as { sealed: string }).sealed);
  assert.equal(plain.includes(access), false, "only hashes are sealed");
  await env.close();

  // A token is bound to its resource: a listener on another address or port does not accept it.
  const elsewhere = await setup(t, { filePath: env.filePath });
  assert.notEqual(elsewhere.port, env.port);
  assert.equal((await mcp(elsewhere, access, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401, "other resource");
  await elsewhere.close();
  const restarted = await setup(t, { filePath: env.filePath, port: env.port });
  assert.equal((await mcp(restarted, access, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200, "grant restored");

  const dir = await mkdtemp(join(tmpdir(), "orvlet-remote-mcp-bad-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const badPath = join(dir, "remote-mcp-grants.json");
  await writeFile(badPath, "{not json");
  const broken = await setup(t, { filePath: badPath });
  assert.match(broken.service.unavailableReason() ?? "", /not valid/u);
  assert.equal((await register(broken)).status, 503);
  assert.equal(await readFile(badPath, "utf8"), "{not json", "original bytes kept");
});

test("redirect and name rules (unit)", () => {
  assert.equal(validateRemoteMcpRedirectUri("http://[::1]:5000/cb").ok, true);
  assert.equal(validateRemoteMcpRedirectUri("http://localhost:5000/cb").ok, true);
  assert.equal(validateRemoteMcpRedirectUri("https://app.example/oauth/callback?x=1").ok, true);
  assert.equal(validateRemoteMcpRedirectUri("http://localhost.evil.example:5000/cb").ok, false);
  assert.equal(validateRemoteMcpRedirectUri("http://127.0.0.1:5000/c b").ok, false);
  assert.equal(normalizeRemoteMcpClientName("  ‮evil‬  name "), "evil name");
  assert.equal(normalizeRemoteMcpClientName(""), "Unnamed MCP client");
  assert.equal([...normalizeRemoteMcpClientName("x".repeat(500))].length, 80);
});
