// Run with: pnpm exec tsx --test tests/remote-mcp-listener-wiring.row3060.test.ts
// Needs docs/parity-workstreams/receipts/row3060-night-20261107/shared-wiring-request.patch applied.
// The real remote-control HTTPS listener (startRemoteControlListener) routes OAuth and /mcp to the
// remote MCP router only after its own rate, Host and Origin checks, and leaves /api/v1 unchanged.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity } from "node:tls";
import test from "node:test";
import { RemoteControlPairing, RemoteControlRateLimiter } from "../packages/desktop/src/main/remoteControl/remoteControlAuth.ts";
import { createRemoteControlCertificate } from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";
import { startRemoteControlListener, type RemoteControlHttpBackend } from "../packages/desktop/src/main/remoteControl/remoteControlHttp.ts";
import { createRemoteMcpService } from "../packages/desktop/src/main/remoteMcp/remoteMcpService.ts";

const fakeEncryption = {
  encrypt: async (plaintext: string) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.slice("sealed:".length), "base64").toString(),
};

function call(port: number, ca: string, options: { path: string; method?: string; host?: string; headers?: Record<string, string>; body?: string }) {
  return new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((resolve, reject) => {
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        ca,
        checkServerIdentity: (_host, cert) => checkServerIdentity("127.0.0.1", cert),
        headers: { host: options.host ?? `127.0.0.1:${port}`, ...options.headers },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString() }));
      },
    );
    request.on("error", reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}

test("the remote-control listener serves the MCP endpoint behind its own checks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-remote-mcp-wiring-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const certificate = await createRemoteControlCertificate("127.0.0.1");
  const limiter = new RemoteControlRateLimiter();
  const pairing = new RemoteControlPairing(() => "ABCDEFGH");
  const service = createRemoteMcpService({
    filePath: join(dir, "remote-mcp-grants.json"),
    encryption: fakeEncryption,
    now: Date.now,
    version: "test",
    devices: () => [],
    isAuthLocked: (source) => limiter.isAuthLocked(source, Date.now()),
    recordAuthFailure: (source) => limiter.recordAuthFailure(source, Date.now()),
    spendPairingCode: async (code, source) => pairing.attempt(code, source, Date.now()),
    bridge: async () => ({ workspaces: [] }),
  });
  await service.start();
  const backend = {
    now: Date.now,
    devices: () => [],
    tasks: { get: () => ({ version: 0, value: [] }), wait: async () => undefined, release: () => undefined },
    remoteMcp: () => service.router,
  } as unknown as RemoteControlHttpBackend;
  const listener = await startRemoteControlListener({
    address: "127.0.0.1",
    port: 0,
    certificatePem: certificate.certificatePem,
    privateKeyPem: certificate.privateKeyPem,
    backend,
    limiter,
  });
  t.after(() => listener.close());
  const ca = certificate.certificatePem;
  const metadata = await call(listener.port, ca, { path: "/.well-known/oauth-authorization-server" });
  assert.equal(metadata.status, 200);
  assert.equal((JSON.parse(metadata.text) as { issuer: string }).issuer, `https://127.0.0.1:${listener.port}`);
  // DNS rebinding: a foreign Host never reaches the router.
  assert.equal((await call(listener.port, ca, { path: "/.well-known/oauth-authorization-server", host: "evil.example" })).status, 421);
  // A cross-origin approval is refused by the listener before the router.
  const crossOrigin = await call(listener.port, ca, {
    path: "/oauth/approve",
    method: "POST",
    headers: { origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ requestId: "x".repeat(43), decision: "approve" }),
  });
  assert.equal(crossOrigin.status, 403);
  const unauthorized = await call(listener.port, ca, {
    path: "/mcp",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(unauthorized.status, 401);
  assert.match(String(unauthorized.headers["www-authenticate"]), /resource_metadata=/u);
  // The paired-device API is unchanged: no token is 401 there too, with its own message.
  const api = await call(listener.port, ca, { path: "/api/v1/session" });
  assert.equal(api.status, 401);
  assert.match(api.text, /not paired/u);
});
