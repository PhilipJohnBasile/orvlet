// Run with: pnpm exec tsx --test packages/services/test/nodeApiNetwork.proxy.test.ts
// Network proxy acceptance (specs/network-proxy.md): a local forward proxy and a local HTTPS
// origin under a test root CA prove the Host transport's contract — proxied requests reach the
// origin only through the proxy, bypass-listed hosts connect directly, a wrong root still fails
// verification while the configured root succeeds (direct and through CONNECT), an invalid proxy
// fails closed with no direct fallback, and a blank proxy connects directly even when the shell
// environment points at a dead proxy. Certificates are generated per run with openssl; the whole
// file skips when openssl is unavailable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  createHostApiNetworkTransport,
  resolveHostProxyForUrl,
  type HostApiNetworkOptions,
} from "../src/providers/api/nodeApiNetwork.js";

function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const skip = hasOpenssl() ? false : "openssl is not available to mint the test root CA";

let base = "";
let caPath = "";
let wrongCaPath = "";
let httpsOrigin: Server;
let proxyServer: Server;
let originHits = 0;
let proxyConnects = 0;
let proxyRequests = 0;
let originUrl = "";
let proxyUrl = "";

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
}

function makeCa(dir: string, name: string): void {
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.pem`),
      "-days", "2", "-subj", `/CN=Orvlet Test Root ${name}`,
      "-addext", "basicConstraints=critical,CA:TRUE",
    ],
    { stdio: "ignore" },
  );
}

before(async () => {
  if (skip) return;
  base = await mkdtemp(join(tmpdir(), "orvlet-proxy-acceptance-"));
  makeCa(base, "ca");
  makeCa(base, "wrong-ca");
  caPath = join(base, "ca.pem");
  wrongCaPath = join(base, "wrong-ca.pem");
  await writeFile(join(base, "leaf.ext"), "subjectAltName=IP:127.0.0.1,DNS:localhost\n");
  execFileSync(
    "openssl",
    ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", join(base, "leaf.key"), "-out", join(base, "leaf.csr"), "-subj", "/CN=localhost"],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "x509", "-req", "-in", join(base, "leaf.csr"),
      "-CA", caPath, "-CAkey", join(base, "ca.key"), "-CAcreateserial",
      "-out", join(base, "leaf.pem"), "-days", "2", "-extfile", join(base, "leaf.ext"),
    ],
    { stdio: "ignore" },
  );
  httpsOrigin = createHttpsServer(
    { key: await readFile(join(base, "leaf.key")), cert: await readFile(join(base, "leaf.pem")) },
    (_req, res) => {
      originHits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("origin-ok");
    },
  );
  const originPort = await listen(httpsOrigin);
  originUrl = `https://127.0.0.1:${originPort}/`;

  proxyServer = createHttpServer((req, res) => {
    // Plain-HTTP absolute-form forwarding (not exercised with the HTTPS origin, kept honest).
    proxyRequests += 1;
    if (!req.url) {
      res.writeHead(400).end();
      return;
    }
    const target = new URL(req.url);
    const upstream = httpRequest(
      { hostname: target.hostname, port: target.port, path: target.pathname, method: req.method, headers: req.headers },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  proxyServer.on("connect", (req, clientSocket: Socket, head) => {
    proxyConnects += 1;
    const [host, port] = (req.url ?? "").split(":");
    const upstream = netConnect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
  });
  const proxyPort = await listen(proxyServer);
  proxyUrl = `http://127.0.0.1:${proxyPort}`;
});

after(async () => {
  httpsOrigin?.close();
  proxyServer?.close();
  if (base) await rm(base, { recursive: true, force: true });
});

async function fetchOrigin(options: HostApiNetworkOptions): Promise<string> {
  const transport = createHostApiNetworkTransport(async () => options);
  try {
    const response = await transport.fetch(originUrl);
    assert.equal(response.status, 200);
    return await response.text();
  } finally {
    await transport.disposeAndWait();
  }
}

test("routing: blank proxy is direct, bypass rules match host, suffix, wildcard and port", { skip }, () => {
  assert.equal(resolveHostProxyForUrl("https://api.example.com/v1", {}).kind, "direct");
  assert.equal(resolveHostProxyForUrl("https://api.example.com/v1", { httpProxy: proxyUrl }).kind, "proxy");
  assert.equal(resolveHostProxyForUrl("https://api.example.com/v1", { httpProxy: proxyUrl, noProxy: ".example.com" }).kind, "direct");
  assert.equal(resolveHostProxyForUrl("https://deep.api.example.com/v1", { httpProxy: proxyUrl, noProxy: "*.example.com" }).kind, "direct");
  assert.equal(resolveHostProxyForUrl("https://api.example.com:8443/v1", { httpProxy: proxyUrl, noProxy: "api.example.com:8443" }).kind, "direct");
  assert.equal(resolveHostProxyForUrl("https://api.example.com:9443/v1", { httpProxy: proxyUrl, noProxy: "api.example.com:8443" }).kind, "proxy");
  assert.equal(resolveHostProxyForUrl("https://other.test/v1", { httpProxy: proxyUrl, noProxy: "*" }).kind, "direct");
  assert.equal(resolveHostProxyForUrl("https://api.example.com/v1", { httpProxy: "://broken" }).kind, "invalid");
});

async function expectTlsFailure(run: Promise<string>): Promise<void> {
  try {
    await run;
  } catch (error) {
    const text = `${error instanceof Error ? error.message : String(error)} ${error instanceof Error && error.cause instanceof Error ? error.cause.message : ""}`;
    assert.match(text, /certificate|self.signed|unable to verify/i);
    return;
  }
  assert.fail("expected the request to fail TLS verification");
}

test("direct: the configured root is trusted, no root and a wrong root fail verification", { skip }, async () => {
  assert.equal(await fetchOrigin({ caCertPath: caPath }), "origin-ok");
  await expectTlsFailure(fetchOrigin({}));
  await expectTlsFailure(fetchOrigin({ caCertPath: wrongCaPath }));
});

test("proxied: HTTPS reaches the origin only through the proxy; bypass hosts go direct", { skip }, async () => {
  const connectsBefore = proxyConnects;
  assert.equal(await fetchOrigin({ httpProxy: proxyUrl, caCertPath: caPath }), "origin-ok");
  assert.ok(proxyConnects > connectsBefore, "expected the request to tunnel through the proxy");

  const afterProxied = proxyConnects;
  assert.equal(await fetchOrigin({ httpProxy: proxyUrl, noProxy: "127.0.0.1", caCertPath: caPath }), "origin-ok");
  assert.equal(proxyConnects, afterProxied, "bypass-listed host must not touch the proxy");
});

test("blank proxy ignores a dead proxy from the environment; an invalid proxy fails closed", { skip }, async () => {
  const hitsBefore = originHits;
  await assert.rejects(fetchOrigin({ httpProxy: "://broken", caCertPath: caPath }), /Configured Host proxy URL is invalid/);
  assert.equal(originHits, hitsBefore, "an invalid proxy must not fall back to a direct request");

  const previous = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = "http://127.0.0.1:1";
  try {
    assert.equal(await fetchOrigin({ caCertPath: caPath }), "origin-ok");
  } finally {
    if (previous === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = previous;
  }
  void proxyRequests;
});
