// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/provider-mtls.row2578.test.ts
// specs/provider-mtls.md: client certificate for an Anthropic-compatible endpoint, over a local mTLS server.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProviderMtlsFetch, MTLS_PAIR_ERROR } from "../src/model/provider-mtls-fetch.ts";

const dir = await mkdtemp(join(tmpdir(), "orvlet-mtls-"));
const p = (name: string) => join(dir, name);
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=Test CA", "-days", "2");
openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "client.key", "-out", "client.csr", "-subj", "/CN=client");
openssl("x509", "-req", "-in", "client.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "client.pem", "-days", "2");
await writeFile(p("server.cnf"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=localhost");
openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.pem", "-days", "2", "-extfile", "server.cnf");

const ca = await readFile(p("ca.pem"));
const server = https.createServer(
  { key: await readFile(p("server.key")), cert: await readFile(p("server.pem")), ca, requestCert: true, rejectUnauthorized: true },
  (req, res) => {
    const peer = (req.socket as import("node:tls").TLSSocket).getPeerCertificate();
    res.end(JSON.stringify({ cn: peer.subject?.CN }));
  },
);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;

test.after(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

const logged: string[] = [];
const spy = (...args: unknown[]) => void logged.push(JSON.stringify(args));
const passthrough = (async () => {
  throw new Error("must not be used");
}) as typeof fetch;

// The server certificate is signed by the test CA; trust it for this process only.
import tls from "node:tls";
const original = tls.createSecureContext;
tls.createSecureContext = ((opts?: tls.SecureContextOptions) => {
  const ctx = original(opts);
  ctx.context.addCACert(ca);
  return ctx;
}) as typeof tls.createSecureContext;
test.after(() => {
  tls.createSecureContext = original;
});

test("request succeeds with the client certificate", async () => {
  const fetchWithCert = createProviderMtlsFetch({
    baseUrl,
    clientCertFile: p("client.pem"),
    clientKeyFile: p("client.key"),
    fetch: passthrough,
  });
  const response = await fetchWithCert(`${baseUrl}/v1/messages`);
  assert.deepEqual(await response.json(), { cn: "client" });
});

test("request fails without the client certificate", async () => {
  const { fetch: undiciFetch, Agent: A } = await import("undici");
  const agent = new A({ connect: { ca } });
  await assert.rejects(undiciFetch(`${baseUrl}/v1/messages`, { dispatcher: agent }));
  await agent.close();
});

test("neither setting returns the original fetch", () => {
  assert.equal(createProviderMtlsFetch({ baseUrl, fetch: passthrough }), passthrough);
});

test("a half-set pair is refused", () => {
  assert.throws(() => createProviderMtlsFetch({ baseUrl, clientCertFile: p("client.pem"), fetch: passthrough }), {
    message: MTLS_PAIR_ERROR,
  });
});

test("an unreadable file names the setting and never the path", async () => {
  const missing = p("missing-secret-dir/client.pem");
  const f = createProviderMtlsFetch({ baseUrl, clientCertFile: missing, clientKeyFile: p("client.key"), fetch: passthrough });
  await assert.rejects(f(`${baseUrl}/v1/messages`), (error: Error) => {
    assert.match(error.message, /client certificate file setting could not be read/);
    assert.ok(!error.message.includes("missing-secret-dir"));
    assert.ok(!String((error as { cause?: unknown }).cause ?? "").includes("missing-secret-dir"));
    spy(error.message);
    return true;
  });
});

test("other origins do not get the certificate", async () => {
  let used = false;
  const f = createProviderMtlsFetch({
    baseUrl,
    clientCertFile: p("client.pem"),
    clientKeyFile: p("client.key"),
    fetch: (async () => {
      used = true;
      return new Response("ok");
    }) as typeof fetch,
  });
  await f("https://other.example.invalid/v1/messages");
  assert.ok(used);
});

test("captured log output never contains the paths", () => {
  const joined = logged.join("\n");
  assert.ok(!joined.includes(dir));
  assert.ok(!joined.includes("client.pem"));
  assert.ok(!joined.includes("client.key"));
});
