// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/services/test/hostProxyRouting.test.ts
// specs/network-proxy.md "System proxy, PAC, WPAD and SOCKS5": loopback fixtures only (an origin,
// an HTTP CONNECT proxy, a SOCKS5 proxy and a PAC file server). Host names such as
// provider.invalid never resolve, so a request to one succeeds only through a proxy fixture.
import assert from "node:assert/strict";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer, connect, type Server as NetServer, type Socket } from "node:net";
import test, { after, before, beforeEach } from "node:test";
import {
  createHostApiNetworkTransport,
  type HostApiNetworkOptions,
} from "../src/providers/api/nodeApiNetwork.js";
import { parseScutilProxy } from "../src/providers/api/systemProxy.js";

let origin: Server;
let originPort = 0;
let originHits = 0;
let connectProxy: Server;
let connectPort = 0;
let connectTargets: string[] = [];
let socksProxy: NetServer;
let socksPort = 0;
let socksTargets: string[] = [];
let socksLogins: string[] = [];
let pacServer: Server;
let pacPort = 0;
let pacHits = 0;
let pacBody = "";
const SOCKS_USER = "fixture-user";
const SOCKS_PASSWORD = "fixture-secret-pw";

function listenHttp(server: Server): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)),
  );
}

function startSocks(): Promise<number> {
  socksProxy = createNetServer((client) => {
    client.on("error", () => {});
    let stage: "greeting" | "login" | "request" | "piped" = "greeting";
    let buffer = Buffer.alloc(0);
    client.on("data", (chunk) => {
      if (stage === "piped") return;
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting") {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]!) return;
        const methods = [...buffer.subarray(2, 2 + buffer[1]!)];
        buffer = buffer.subarray(2 + buffer[1]!);
        if (methods.includes(2)) {
          client.write(Buffer.from([5, 2]));
          stage = "login";
        } else {
          client.write(Buffer.from([5, 0]));
          stage = "request";
        }
      }
      if (stage === "login") {
        if (buffer.length < 2) return;
        const ulen = buffer[1]!;
        if (buffer.length < 3 + ulen) return;
        const plen = buffer[2 + ulen]!;
        if (buffer.length < 3 + ulen + plen) return;
        const user = buffer.subarray(2, 2 + ulen).toString();
        const pass = buffer.subarray(3 + ulen, 3 + ulen + plen).toString();
        buffer = buffer.subarray(3 + ulen + plen);
        socksLogins.push(user);
        if (user !== SOCKS_USER || pass !== SOCKS_PASSWORD) {
          client.end(Buffer.from([1, 1]));
          return;
        }
        client.write(Buffer.from([1, 0]));
        stage = "request";
      }
      if (stage === "request") {
        if (buffer.length < 5) return;
        const atyp = buffer[3];
        if (atyp !== 3) {
          client.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const nameLength = buffer[4]!;
        if (buffer.length < 7 + nameLength) return;
        socksTargets.push(`${buffer.subarray(5, 5 + nameLength).toString()}:${buffer.readUInt16BE(5 + nameLength)}`);
        stage = "piped";
        const upstream = connect(originPort, "127.0.0.1", () => {
          client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", () => client.destroy());
      }
    });
  });
  return new Promise((resolve) =>
    socksProxy.listen(0, "127.0.0.1", () => resolve((socksProxy.address() as { port: number }).port)),
  );
}

before(async () => {
  origin = createHttpServer((req, res) => {
    originHits += 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  originPort = await listenHttp(origin);
  connectProxy = createHttpServer((_req, res) => {
    res.statusCode = 405;
    res.end();
  });
  connectProxy.on("connect", (req, clientSocket: Socket) => {
    connectTargets.push(req.url ?? "");
    const upstream = connect(originPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  connectPort = await listenHttp(connectProxy);
  socksPort = await startSocks();
  pacServer = createHttpServer((_req, res) => {
    pacHits += 1;
    res.end(pacBody);
  });
  pacPort = await listenHttp(pacServer);
});

after(async () => {
  for (const server of [origin, connectProxy, pacServer]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await new Promise((resolve) => socksProxy.close(resolve));
});

beforeEach(() => {
  originHits = 0;
  connectTargets = [];
  socksTargets = [];
  socksLogins = [];
  pacHits = 0;
  pacBody = "";
});

const providerUrl = () => `http://provider.invalid:${originPort}/v1/chat`;
const pacUrl = () => `http://127.0.0.1:${pacPort}/proxy.pac`;

async function call(options: HostApiNetworkOptions, url = providerUrl(), deps = {}) {
  const transport = createHostApiNetworkTransport(async () => options, { routingDeps: deps });
  try {
    const response = await transport.fetch(url, { method: "POST", body: "{}" });
    return { status: response.status, body: await response.json() };
  } finally {
    await transport.disposeAndWait();
  }
}

test("everything is off by default: direct connection, no scutil, PAC or WPAD touched", async () => {
  let touched = 0;
  const deps = {
    platform: "darwin",
    runScutil: async () => (touched++, ""),
    fetchText: async () => (touched++, ""),
    resolveHost: async () => (touched++, undefined),
  };
  pacBody = "function FindProxyForURL(){return 'PROXY 127.0.0.1:1';}";
  const result = await call({}, `http://127.0.0.1:${originPort}/direct`, deps);
  assert.equal(result.status, 200);
  assert.equal(touched, 0);
  assert.equal(pacHits, 0);
  assert.deepEqual([connectTargets, socksTargets], [[], []]);
  await assert.rejects(call({}, providerUrl(), deps));
  assert.equal(touched, 0);
});

test("an HTTP CONNECT proxy (explicit setting) carries the provider request", async () => {
  const result = await call({ httpProxy: `http://127.0.0.1:${connectPort}` });
  assert.equal(result.status, 200);
  assert.deepEqual(connectTargets, [`provider.invalid:${originPort}`]);
});

test("a SOCKS5 proxy carries the provider request using domain addressing", async () => {
  const result = await call({ socks5Proxy: `socks5://127.0.0.1:${socksPort}` });
  assert.equal(result.status, 200);
  assert.deepEqual(socksTargets, [`provider.invalid:${originPort}`]);
  assert.equal(originHits, 1);
});

test("SOCKS5 username/password works, and a rejection names the proxy but never the password", async () => {
  const good = await call({
    socks5Proxy: `socks5://${SOCKS_USER}:${SOCKS_PASSWORD}@127.0.0.1:${socksPort}`,
  });
  assert.equal(good.status, 200);
  assert.deepEqual(socksLogins, [SOCKS_USER]);
  await assert.rejects(
    call({ socks5Proxy: `socks5://${SOCKS_USER}:wrong@127.0.0.1:${socksPort}` }),
    (error: Error) => {
      assert.match(error.message, new RegExp(`socks5://127\\.0\\.0\\.1:${socksPort}`));
      assert.match(error.message, /rejected/);
      assert.ok(!error.message.includes("wrong") && !error.message.includes(SOCKS_PASSWORD));
      assert.ok(!error.message.includes(SOCKS_USER));
      return true;
    },
  );
});

test("an unreachable SOCKS5 proxy fails naming it, with no direct fallback", async () => {
  await assert.rejects(
    call({ socks5Proxy: "socks5://127.0.0.1:1" }, `http://127.0.0.1:${originPort}/x`),
    /socks5:\/\/127\.0\.0\.1:1/,
  );
  assert.equal(originHits, 0);
});

test("a PAC file served on loopback selects an HTTP proxy, SOCKS5 or DIRECT per host", async () => {
  pacBody = `function FindProxyForURL(url, host) {
    if (shExpMatch(host, "socks.*")) return "SOCKS5 127.0.0.1:${socksPort}; DIRECT";
    if (isPlainHostName(host) || dnsDomainIs(host, "127.0.0.1")) return "DIRECT";
    return "PROXY 127.0.0.1:${connectPort}; DIRECT";
  }`;
  const options = { pacUrl: pacUrl() };
  const viaHttp = await call(options);
  assert.equal(viaHttp.status, 200);
  assert.deepEqual(connectTargets, [`provider.invalid:${originPort}`]);
  const viaSocks = await call(options, `http://socks.invalid:${originPort}/a`);
  assert.equal(viaSocks.status, 200);
  assert.deepEqual(socksTargets, [`socks.invalid:${originPort}`]);
  const direct = await call(options, `http://127.0.0.1:${originPort}/d`);
  assert.equal(direct.status, 200);
  assert.equal(connectTargets.length, 1);
  assert.ok(pacHits >= 1);
});

test("a PAC proxy that is down fails naming that proxy and does not try the DIRECT entry", async () => {
  pacBody = `function FindProxyForURL(){ return "PROXY 127.0.0.1:1; DIRECT"; }`;
  await assert.rejects(
    call({ pacUrl: pacUrl() }, `http://127.0.0.1:${originPort}/x`),
    /http:\/\/127\.0\.0\.1:1/,
  );
  assert.equal(originHits, 0);
});

test("PAC evaluation is sandboxed and time-bounded; errors name the PAC URL", async () => {
  pacBody = `function FindProxyForURL(){ while (true) {} }`;
  const started = Date.now();
  await assert.rejects(call({ pacUrl: pacUrl() }), (error: Error) => {
    assert.match(error.message, /PAC script http:\/\/127\.0\.0\.1:\d+ failed: PAC evaluation exceeded/);
    return true;
  });
  assert.ok(Date.now() - started < 5_000);
  pacBody = `function FindProxyForURL(){ return this.constructor.constructor("return process.pid")(); }`;
  await assert.rejects(call({ pacUrl: pacUrl() }), /PAC evaluation failed/);
  pacBody = `function FindProxyForURL(){ return (function(){}).constructor("return 1")(); }`;
  await assert.rejects(call({ pacUrl: pacUrl() }), /PAC evaluation failed/);
  pacBody = `var x = typeof process === "undefined" && typeof require === "undefined"; function FindProxyForURL(){ return x ? "DIRECT" : "PROXY 127.0.0.1:1"; }`;
  assert.equal((await call({ pacUrl: pacUrl() }, `http://127.0.0.1:${originPort}/s`)).status, 200);
});

test("PAC url with a non-http scheme and an unreadable PAC fail closed", async () => {
  await assert.rejects(call({ pacUrl: "file:///etc/hosts" }), /must be http/);
  await assert.rejects(
    call({ pacUrl: "http://127.0.0.1:1/p.pac" }, `http://127.0.0.1:${originPort}/x`),
    /PAC script http:\/\/127\.0\.0\.1:1 failed/,
  );
  assert.equal(originHits, 0);
});

const SCUTIL = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : bypass.invalid
  }
  HTTPEnable : 1
  HTTPPort : ${"%PORT%"}
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
  ProxyAutoConfigEnable : 0
}`;

test("scutil output is parsed", () => {
  const snapshot = parseScutilProxy(SCUTIL.replace("%PORT%", "8080"));
  assert.equal(snapshot.http, "http://127.0.0.1:8080");
  assert.equal(snapshot.https, undefined);
  assert.deepEqual(snapshot.exceptions, ["*.local", "bypass.invalid"]);
});

test("following the system proxy (mocked scutil) routes through it and honours exceptions", async () => {
  let runs = 0;
  const deps = {
    platform: "darwin",
    runScutil: async () => (runs++, SCUTIL.replace("%PORT%", String(connectPort))),
  };
  const result = await call({ followSystemProxy: true }, providerUrl(), deps);
  assert.equal(result.status, 200);
  assert.deepEqual(connectTargets, [`provider.invalid:${originPort}`]);
  const bypassed = await call(
    { followSystemProxy: true },
    `http://bypass.invalid:${originPort}/x`,
    deps,
  ).catch((error: Error) => error);
  assert.ok(bypassed instanceof Error, "an excepted host connects directly (and invalid DNS fails)");
  assert.equal(connectTargets.length, 1);
  assert.equal(runs, 2);
});

test("a system PAC URL is followed only when system proxy following is on", async () => {
  pacBody = `function FindProxyForURL(){ return "PROXY 127.0.0.1:${connectPort}"; }`;
  const scutil = `<dictionary> {\n  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : ${pacUrl()}\n}`;
  const deps = { platform: "darwin", runScutil: async () => scutil };
  assert.equal((await call({ followSystemProxy: true }, providerUrl(), deps)).status, 200);
  assert.equal(pacHits, 1);
  await assert.rejects(call({}, providerUrl(), deps));
  assert.equal(pacHits, 1);
});

test("system proxy following off macOS and a failing scutil are visible errors", async () => {
  await assert.rejects(
    call({ followSystemProxy: true }, providerUrl(), { platform: "linux" }),
    /only supported on macOS/,
  );
  await assert.rejects(
    call({ followSystemProxy: true }, providerUrl(), {
      platform: "darwin",
      runScutil: async () => {
        throw new Error("boom");
      },
    }),
    /scutil --proxy\) failed: boom/,
  );
});

test("WPAD discovery runs only when opted in and walks domain suffixes", async () => {
  const fetched: string[] = [];
  const deps = {
    hostname: () => "mac.corp.example.com",
    fetchText: async (url: string) => {
      fetched.push(url);
      if (url.includes("wpad.corp.example.com")) throw new Error("HTTP 404");
      return `function FindProxyForURL(){ return "PROXY 127.0.0.1:${connectPort}"; }`;
    },
  };
  assert.equal((await call({ wpad: true }, providerUrl(), deps)).status, 200);
  assert.deepEqual(fetched, [
    "http://wpad.corp.example.com/wpad.dat",
    "http://wpad.example.com/wpad.dat",
  ]);
  fetched.length = 0;
  await assert.rejects(call({}, providerUrl(), deps));
  assert.deepEqual(fetched, []);
  await assert.rejects(
    call({ wpad: true }, providerUrl(), { hostname: () => "mac", fetchText: deps.fetchText }),
    /no domain suffix/,
  );
});
