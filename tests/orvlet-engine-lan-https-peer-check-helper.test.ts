// specs/orvlet-engine-lan-sharing.md, "Interface limit" and "Verification". Regression tests for the
// owner's second-device helper scripts/orvlet-engine-lan-https-peer-check.sh, run on this Mac against
// loopback only (no LAN address, no Local Network prompt, nothing downloaded).
//
// The HTTPS server here is a TEST FIXTURE that imitates the share's /v1 routes; it is not the engine
// and proves nothing about Orvlet's HTTPS sharing. It only shows that the helper reads an answer,
// reports its checks and exits as documented. The real-engine, second-machine acceptance is
// tests/orvlet-engine-lan-sharing-https-peer.test.ts; a physical device on the owner's network is an
// owner step. Covered here:
//   - a share that answers: every check passes, exit 0, the key is never printed;
//   - no TCP connection: exit 1, the Local Network and interface-limit advice is printed, and the
//     helper does not print missing-file noise from reading an empty model answer (row 604 verifier
//     defect: "models.json: No such file or directory");
//   - refused inputs: a PEM with a private key, an http:// address, credentials in the address and a
//     malformed key are refused before any request.
// Each case runs with the tools on PATH and, when present, with stock macOS tools (/usr/bin/curl,
// LibreSSL /usr/bin/openssl), which a second Mac ships.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const HELPER = resolve(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "orvlet-engine-lan-https-peer-check.sh");
const KEY = `orvlet-lan-${"5a".repeat(32)}`;
const MODEL_ID = "fixture/test-model";
const OPENSSL = existsSync("/usr/bin/openssl") ? "/usr/bin/openssl" : "openssl";

/** Tool sets the helper is run with: the inherited PATH, and stock macOS tools when they exist. */
const TOOLSETS: Array<{ name: string; path: string }> = [{ name: "PATH tools", path: process.env.PATH ?? "/usr/bin:/bin" }];
if (existsSync("/usr/bin/curl") && existsSync("/usr/bin/openssl")) TOOLSETS.push({ name: "stock macOS tools", path: "/usr/bin:/bin:/usr/sbin:/sbin" });

interface Fixture {
  dir: string;
  pem: string;
  pemWithKey: string;
  key: string;
}

/** A throwaway P-256 certificate for 127.0.0.1, made with openssl run with arguments only. */
async function makeFixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-peer-helper-"));
  const config = join(dir, "req.cnf");
  await writeFile(config, [
    "[req]",
    "distinguished_name = dn",
    "x509_extensions = ext",
    "prompt = no",
    "[dn]",
    "CN = Orvlet helper test fixture",
    "[ext]",
    "basicConstraints = critical,CA:FALSE",
    "keyUsage = critical,digitalSignature",
    "extendedKeyUsage = serverAuth",
    "subjectAltName = IP:127.0.0.1",
    "",
  ].join("\n"));
  const keyPath = join(dir, "key.pem");
  const pemPath = join(dir, "cert.pem");
  await execFileAsync(OPENSSL, ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyPath]);
  await execFileAsync(OPENSSL, ["req", "-new", "-x509", "-key", keyPath, "-days", "30", "-sha256", "-config", config, "-out", pemPath]);
  const pemWithKey = join(dir, "cert-and-key.pem");
  await writeFile(pemWithKey, `${await readFile(pemPath, "utf8")}${await readFile(keyPath, "utf8")}`);
  return { dir, pem: pemPath, pemWithKey, key: await readFile(keyPath, "utf8") };
}

/** Fixture server imitating the share's /v1/models and streamed /v1/chat/completions with a bearer key. */
async function startFixtureServer(fixture: Fixture): Promise<{ server: Server; port: number }> {
  const server = createServer({ cert: await readFile(fixture.pem, "utf8"), key: fixture.key }, (request, response) => {
    if (request.headers.authorization !== `Bearer ${KEY}`) {
      response.writeHead(401, { "content-type": "application/json" }).end('{"error":{"message":"missing or wrong key"}}');
      return;
    }
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: MODEL_ID, object: "model" }] }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ORVLET_LAN_PEER_ACCEPTED" } }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      });
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, port: (server.address() as AddressInfo).port };
}

async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

async function runHelper(args: string[], stdin: string, path: string): Promise<{ code: number | null; output: string }> {
  return new Promise((done, fail) => {
    const child = spawn("/bin/sh", [HELPER, ...args], { env: { PATH: path, HOME: tmpdir(), LC_ALL: "C" }, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, output });
    });
    child.stdin.end(stdin);
  });
}

test("the second-device helper passes against an answering HTTPS share (fixture) and never prints the key", async () => {
  const fixture = await makeFixture();
  const { server, port } = await startFixtureServer(fixture);
  try {
    for (const tools of TOOLSETS) {
      const { code, output } = await runHelper([`https://127.0.0.1:${port}/v1`, fixture.pem], `${KEY}\n`, tools.path);
      assert.equal(code, 0, `${tools.name}: helper exit 0\n${output}`);
      assert.doesNotMatch(output, /^FAIL /mu, `${tools.name}: no failed check\n${output}`);
      for (const check of [
        "PASS HTTPS with the exported certificate and pinned key (curl exit)",
        "PASS model list (HTTP status)",
        "PASS request without the key is refused",
        "PASS the share is untrusted without the exported certificate (curl exit 60)",
        "PASS streamed chat (curl exit)",
        "PASS streamed chat ended with [DONE]",
        "PASS the shared model answered with text",
        "Peer HTTPS check passed.",
      ]) assert.ok(output.includes(check), `${tools.name}: ${check}\n${output}`);
      assert.ok(output.includes(`First model: ${MODEL_ID}`), `${tools.name}: first model is read from the answer`);
      assert.ok(output.includes("This device's address as seen by the share: 127.0.0.1"), `${tools.name}: own address reported`);
      assert.ok(!output.includes(KEY) && !output.includes("5a5a5a5a"), `${tools.name}: the key is never printed`);
      assert.doesNotMatch(output, /No such file or directory/u, `${tools.name}: no missing-file noise`);
    }
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("with no TCP connection the helper fails with interface-limit advice and no missing-file noise", async () => {
  const fixture = await makeFixture();
  const port = await closedPort();
  try {
    for (const tools of TOOLSETS) {
      const { code, output } = await runHelper([`https://127.0.0.1:${port}/v1`, fixture.pem], `${KEY}\n`, tools.path);
      assert.equal(code, 1, `${tools.name}: a share that cannot be reached is never a pass\n${output}`);
      assert.match(output, /^FAIL HTTPS with the exported certificate and pinned key \(curl exit\) \(expected 0, got 7\)$/mu, `${tools.name}\n${output}`);
      assert.match(output, /No TCP connection \(curl 7\)/u);
      assert.match(output, /Privacy & Security > Local Network/u);
      assert.match(output, /An HTTPS share answers only devices that reach the Mac on the network that owns its address/u);
      assert.match(output, /a virtual machine or Internet Sharing client on that Mac must use the address of its own network/u);
      assert.match(output, /that is an Orvlet bug: please report it/u);
      assert.ok(output.includes("This device's address as seen by the share: unknown (no connection)"), `${tools.name}\n${output}`);
      assert.ok(output.includes("First model: none"));
      assert.match(output, /^FAIL a loaded model is listed/mu);
      assert.ok(output.trimEnd().endsWith("Peer HTTPS check failed."), `${tools.name}\n${output}`);
      // Row 604 verifier defect: `tr` reading a models file that curl never wrote.
      assert.doesNotMatch(output, /No such file or directory/u, `${tools.name}: no missing-file noise\n${output}`);
      assert.doesNotMatch(output, /models\.json/u, `${tools.name}: no internal file names\n${output}`);
      assert.ok(!output.includes(KEY), `${tools.name}: the key is never printed`);
    }
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("the helper refuses unsafe or malformed inputs before any request", async () => {
  const fixture = await makeFixture();
  const port = await closedPort();
  const url = `https://127.0.0.1:${port}/v1`;
  try {
    const cases: Array<{ name: string; args: string[]; stdin: string; message: RegExp }> = [
      { name: "PEM with a private key", args: [url, fixture.pemWithKey], stdin: `${KEY}\n`, message: /contains a private key/u },
      { name: "http:// address", args: [`http://127.0.0.1:${port}/v1`, fixture.pem], stdin: `${KEY}\n`, message: /must be the https:\/\/…\/v1 address/u },
      { name: "credentials in the address", args: [`https://user:pw@127.0.0.1:${port}/v1`, fixture.pem], stdin: `${KEY}\n`, message: /must not contain a query, a fragment or credentials/u },
      { name: "malformed key", args: [url, fixture.pem], stdin: "orvlet-lan-not-a-key\n", message: /does not look like the LAN key/u },
      { name: "empty key", args: [url, fixture.pem], stdin: "", message: /does not look like the LAN key/u },
      { name: "missing certificate", args: [url, join(fixture.dir, "absent.pem")], stdin: `${KEY}\n`, message: /cannot read/u },
    ];
    for (const item of cases) {
      const { code, output } = await runHelper(item.args, item.stdin, TOOLSETS[0]!.path);
      assert.equal(code, 1, `${item.name}: refused\n${output}`);
      assert.match(output, item.message, `${item.name}\n${output}`);
      assert.doesNotMatch(output, /^(PASS|FAIL) /mu, `${item.name}: refused before any check runs`);
      assert.ok(!output.includes(KEY), `${item.name}: the key is never printed`);
    }
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});
