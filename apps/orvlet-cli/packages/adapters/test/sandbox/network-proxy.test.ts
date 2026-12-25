// Network allowlist of the command sandbox (specs/command-sandbox.md, "Network allowlist").
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/network-proxy.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type {
  ExecutionNetworkAccessDecision,
  ExecutionNetworkAccessPort,
  ExecutionNetworkAccessRequest,
  ExecutionRequest,
  ExecutionResult,
} from "@orvlet/contracts";
import {
  commandSandboxAllowlist,
  commandSandboxPolicySchema,
  matchNetworkHost,
  normalizeNetworkHost,
  normalizeNetworkHostPattern,
} from "@orvlet/shared/command-sandbox";
import { buildBubblewrapArgs, buildSeatbeltProfile } from "@orvlet/shared/command-sandbox-spawn";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";
import {
  CommandNetworkProxy,
  NETWORK_PROXY_ERROR_HEADER,
  forwardedHead,
  isLocalOrPrivateAddress,
  parseProxyRequestHead,
  parseProxyTarget,
  proxyCredentialFromHeaders,
} from "../../src/sandbox/network-proxy.ts";

const PATHS = { writableRoots: ["/w"], protectedSubpaths: [], protectedLiterals: [] };

// ---------------------------------------------------------------------------------------------
// Host matching

test("hosts are normalized: case, trailing dot, IPv6 brackets; junk is rejected", () => {
  assert.equal(normalizeNetworkHost("Registry.NPMJS.org."), "registry.npmjs.org");
  assert.equal(normalizeNetworkHost("[::1]"), "::1");
  assert.equal(normalizeNetworkHost("10.0.0.5"), "10.0.0.5");
  assert.equal(normalizeNetworkHost("300.1.1.1"), undefined);
  for (const bad of ["", "a b", "http://x.com", "x.com/path", "user@x.com", "x.com:443", "-bad.com", "*"]) {
    assert.equal(normalizeNetworkHost(bad), undefined, bad);
  }
});

test("patterns: exact hosts and *.domain wildcards; bare or single-label wildcards are rejected", () => {
  assert.equal(normalizeNetworkHostPattern("*.Example.com"), "*.example.com");
  assert.equal(normalizeNetworkHostPattern("pypi.org"), "pypi.org");
  for (const bad of ["*", "*.com", "*.*.example.com", "**.example.com", "*.10.0.0.1", "example.*"]) {
    assert.equal(normalizeNetworkHostPattern(bad), undefined, bad);
  }
});

test("a wildcard matches subdomains at any depth but not the domain itself; exact wins", () => {
  assert.equal(matchNetworkHost("a.example.com", ["*.example.com"]), "pattern");
  assert.equal(matchNetworkHost("a.b.example.com", ["*.example.com"]), "pattern");
  assert.equal(matchNetworkHost("example.com", ["*.example.com"]), undefined);
  assert.equal(matchNetworkHost("badexample.com", ["*.example.com"]), undefined);
  assert.equal(matchNetworkHost("a.example.com", ["*.example.com", "a.example.com"]), "exact");
  assert.equal(matchNetworkHost("example.org", ["example.com"]), undefined);
});

test("presets and the user's list form the allowlist; only user entries are exact", () => {
  const list = commandSandboxAllowlist({ allowedDomains: ["localhost", "*.corp.example"], networkPresets: ["pypi", "npm"] });
  assert.deepEqual(list.exact, ["localhost"]);
  assert.ok(list.patterns.includes("pypi.org"));
  assert.ok(list.patterns.includes("registry.npmjs.org"));
  assert.ok(list.patterns.includes("*.corp.example"));
  assert.equal(matchNetworkHost("files.pythonhosted.org", list.patterns), "exact");
});

test("the policy schema validates and normalizes allowed hosts and presets", () => {
  const parsed = commandSandboxPolicySchema.parse({
    mode: "workspace-write",
    network: "allowlist",
    autoApprove: false,
    allowedDomains: ["PyPI.org.", "*.Example.com"],
    networkPresets: ["crates"],
  });
  assert.deepEqual(parsed.allowedDomains, ["pypi.org", "*.example.com"]);
  assert.equal(commandSandboxPolicySchema.safeParse({ mode: "read-only", allowedDomains: ["*"] }).success, false);
  assert.equal(commandSandboxPolicySchema.safeParse({ mode: "read-only", networkPresets: ["cdn"] }).success, false);
});

// ---------------------------------------------------------------------------------------------
// Profiles

test("Seatbelt allowlist profile allows only the proxy's loopback port", () => {
  const profile = buildSeatbeltProfile({ mode: "workspace-write", network: "allowlist", paths: PATHS, privateStateRules: [], networkProxyPort: 43123 });
  assert.match(profile.profile, /\(allow network-outbound \(remote ip "localhost:43123"\)\)/u);
  assert.doesNotMatch(profile.profile, /\(allow network\*\)/u);
  assert.doesNotMatch(profile.profile, /mDNSResponder|dnssd|nsurlsessiond/u);
  const noProxy = buildSeatbeltProfile({ mode: "workspace-write", network: "allowlist", paths: PATHS, privateStateRules: [] });
  assert.doesNotMatch(noProxy.profile, /allow network/u);
  assert.throws(() => buildSeatbeltProfile({ mode: "read-only", network: "allowlist", paths: PATHS, privateStateRules: [], networkProxyPort: 0 }));
});

test("bubblewrap: allowlist unshares the network (fail closed on Linux)", () => {
  assert.ok(buildBubblewrapArgs({ network: "allowlist", paths: PATHS }).includes("--unshare-net"));
});

// ---------------------------------------------------------------------------------------------
// Request parsing

test("CONNECT and absolute-form requests are parsed; other forms are refused", () => {
  const head = parseProxyRequestHead("CONNECT pypi.org:443 HTTP/1.1\r\nHost: pypi.org:443\r\nProxy-Authorization: Basic b3J2bGV0OnNlY3JldA==");
  assert.ok(head);
  assert.equal(head.method, "CONNECT");
  assert.deepEqual(parseProxyTarget(head.method, head.target), { host: "pypi.org", port: 443 });
  assert.equal(proxyCredentialFromHeaders(head.headerLines), "secret");
  assert.deepEqual(parseProxyTarget("CONNECT", "[::1]:8443"), { host: "::1", port: 8443 });
  assert.equal(parseProxyTarget("CONNECT", "pypi.org"), undefined);
  assert.equal(parseProxyTarget("CONNECT", "pypi.org:99999"), undefined);
  assert.equal(parseProxyTarget("CONNECT", "user@pypi.org:443"), undefined);
  assert.deepEqual(parseProxyTarget("GET", "http://Example.com:8080/a?b=1"), { host: "example.com", port: 8080, path: "/a?b=1" });
  assert.equal(parseProxyTarget("GET", "/relative"), undefined);
  assert.equal(parseProxyTarget("GET", "https://example.com/"), undefined);
  assert.equal(parseProxyTarget("GET", "http://user:pw@example.com/"), undefined);
  assert.equal(parseProxyRequestHead("GARBAGE"), undefined);
  assert.equal(parseProxyRequestHead("GET http://x/ HTTP/1.1\r\nno colon line"), undefined);
});

test("the forwarded head drops proxy credentials and asks for one request", () => {
  const head = parseProxyRequestHead("GET http://example.com/x HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic abc\r\nProxy-Connection: keep-alive\r\nAccept: */*")!;
  const forwarded = forwardedHead(head, { host: "example.com", port: 80, path: "/x" });
  assert.equal(forwarded, "GET /x HTTP/1.1\r\nHost: example.com\r\nAccept: */*\r\nConnection: close\r\n\r\n");
});

test("local and private addresses are recognized", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "224.0.0.1"]) {
    assert.equal(isLocalOrPrivateAddress(address), true, address);
  }
  for (const address of ["151.101.0.223", "8.8.8.8", "2606:4700::6810:84e5", "172.32.0.1"]) {
    assert.equal(isLocalOrPrivateAddress(address), false, address);
  }
});

// ---------------------------------------------------------------------------------------------
// The proxy itself (no sandbox)

let upstream: Server;
let upstreamPort: number;

before(async () => {
  upstream = createServer((request, response) => response.end(`upstream-ok ${request.method} ${request.url}`));
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  upstreamPort = typeof address === "object" && address ? address.port : 0;
});

after(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

function basic(credential: string): string {
  return `Basic ${Buffer.from(`orvlet:${credential}`).toString("base64")}`;
}

function credentialOf(env: Record<string, string>): string {
  return new URL(env.HTTP_PROXY!).password;
}

/** Sends one request head and collects everything until the proxy closes the connection. */
function exchange(port: number, head: string, afterHead?: (socket: Socket, received: () => string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(data));
    socket.write(`${head}\r\n\r\n`);
    afterHead?.(socket, () => data);
  });
}

function allowAll(allowLocalAddress = true): ExecutionNetworkAccessPort {
  return { decide: async () => ({ allowed: true, allowLocalAddress }) };
}

test("requests without the credential of a running command get 407", async () => {
  const proxy = new CommandNetworkProxy();
  const lease = await proxy.acquire(allowAll());
  try {
    const none = await exchange(lease.port, `GET http://127.0.0.1:${upstreamPort}/ HTTP/1.1`);
    assert.match(none, /^HTTP\/1\.1 407 /u);
    const wrong = await exchange(lease.port, `GET http://127.0.0.1:${upstreamPort}/ HTTP/1.1\r\nProxy-Authorization: ${basic("00".repeat(24))}`);
    assert.match(wrong, /^HTTP\/1\.1 407 /u);
  } finally {
    lease.release();
    await proxy.close();
  }
});

test("an allowed plain HTTP request is forwarded without the proxy credential", async () => {
  const proxy = new CommandNetworkProxy();
  const lease = await proxy.acquire(allowAll());
  try {
    const credential = credentialOf(lease.env);
    assert.equal(lease.env.NO_PROXY, "");
    assert.equal(lease.env.https_proxy, lease.env.HTTPS_PROXY);
    const response = await exchange(
      lease.port,
      `GET http://127.0.0.1:${upstreamPort}/hello?x=1 HTTP/1.1\r\nHost: 127.0.0.1:${upstreamPort}\r\nProxy-Authorization: ${basic(credential)}`,
    );
    assert.match(response, /^HTTP\/1\.1 200 /u);
    assert.match(response, /upstream-ok GET \/hello\?x=1/u);
  } finally {
    lease.release();
    await proxy.close();
  }
});

test("CONNECT opens a tunnel after the decision; the request pauses until then", async () => {
  let release!: (decision: ExecutionNetworkAccessDecision) => void;
  const seen: ExecutionNetworkAccessRequest[] = [];
  const proxy = new CommandNetworkProxy();
  const lease = await proxy.acquire({
    decide: (request) => {
      seen.push(request);
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  try {
    const credential = credentialOf(lease.env);
    const response = await exchange(
      lease.port,
      `CONNECT 127.0.0.1:${upstreamPort} HTTP/1.1\r\nProxy-Authorization: ${basic(credential)}`,
      (socket, received) => {
        setTimeout(() => {
          // Still waiting for the decision: nothing was answered yet.
          assert.equal(received(), "");
          assert.deepEqual(seen, [{ host: "127.0.0.1", port: upstreamPort, protocol: "https" }]);
          release({ allowed: true, allowLocalAddress: true });
          setTimeout(() => {
            socket.write(`GET /tunnel HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
          }, 50);
        }, 150);
      },
    );
    assert.match(response, /^HTTP\/1\.1 200 Connection Established\r\n\r\nHTTP\/1\.1 200 /u);
    assert.match(response, /upstream-ok GET \/tunnel/u);
  } finally {
    lease.release();
    await proxy.close();
  }
});

test("the decision port is told the host, the port and the protocol (row 1817)", async () => {
  const seen: ExecutionNetworkAccessRequest[] = [];
  const proxy = new CommandNetworkProxy();
  const lease = await proxy.acquire({
    decide: async (request) => {
      seen.push(request);
      return { allowed: false, refusal: "denied-by-user", message: "no" };
    },
  });
  try {
    const credential = basic(credentialOf(lease.env));
    await exchange(lease.port, `GET http://plain.example:8080/x HTTP/1.1\r\nHost: plain.example:8080\r\nProxy-Authorization: ${credential}`);
    await exchange(lease.port, `CONNECT secure.example:8443 HTTP/1.1\r\nProxy-Authorization: ${credential}`);
    assert.deepEqual(seen, [
      { host: "plain.example", port: 8080, protocol: "http" },
      { host: "secure.example", port: 8443, protocol: "https" },
    ]);
  } finally {
    lease.release();
    await proxy.close();
  }
});

test("a denied host gets 403 with the refusal and is reported", async () => {
  const refused: string[] = [];
  const proxy = new CommandNetworkProxy();
  const lease = await proxy.acquire({
    decide: async () => ({ allowed: false, refusal: "denied-by-user", message: "network access to example.com was denied." }),
    onRefused: (request, reason) => refused.push(`${request.host}:${request.port} ${reason}`),
  });
  try {
    const response = await exchange(lease.port, `CONNECT example.com:443 HTTP/1.1\r\nProxy-Authorization: ${basic(credentialOf(lease.env))}`);
    assert.match(response, /^HTTP\/1\.1 403 /u);
    assert.match(response, new RegExp(`${NETWORK_PROXY_ERROR_HEADER}: denied-by-user`, "u"));
    assert.match(response, /was denied/u);
    assert.deepEqual(refused, ["example.com:443 network access to example.com was denied."]);
  } finally {
    lease.release();
    await proxy.close();
  }
});

test("an allowed name that resolves to a local address is refused unless listed exactly", async () => {
  const refused: string[] = [];
  const proxy = new CommandNetworkProxy({ lookup: async () => ["127.0.0.1"] });
  const lease = await proxy.acquire({
    decide: async (request) => ({ allowed: true, allowLocalAddress: request.host === "listed.test" }),
    onRefused: (request) => refused.push(request.host),
  });
  try {
    const credential = credentialOf(lease.env);
    const rebinding = await exchange(lease.port, `CONNECT rebind.test:${upstreamPort} HTTP/1.1\r\nProxy-Authorization: ${basic(credential)}`);
    assert.match(rebinding, /^HTTP\/1\.1 403 /u);
    assert.match(rebinding, /blocked-local-address/u);
    const listed = await exchange(
      lease.port,
      `GET http://listed.test:${upstreamPort}/ HTTP/1.1\r\nProxy-Authorization: ${basic(credential)}`,
    );
    assert.match(listed, /upstream-ok/u);
    assert.deepEqual(refused, ["rebind.test"]);
  } finally {
    lease.release();
    await proxy.close();
  }
});

test("the listener closes with the last lease and a released credential stops working", async () => {
  const proxy = new CommandNetworkProxy();
  const first = await proxy.acquire(allowAll());
  const second = await proxy.acquire(allowAll());
  assert.equal(first.port, second.port);
  const firstCredential = credentialOf(first.env);
  first.release();
  assert.equal(proxy.isListening, true);
  const stale = await exchange(second.port, `GET http://127.0.0.1:${upstreamPort}/ HTTP/1.1\r\nProxy-Authorization: ${basic(firstCredential)}`);
  assert.match(stale, /^HTTP\/1\.1 407 /u);
  second.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(proxy.isListening, false);
  assert.equal(proxy.activeLeaseCount, 0);
  await assert.rejects(
    () => exchange(second.port, `GET http://127.0.0.1:${upstreamPort}/ HTTP/1.1`),
    /ECONNREFUSED/u,
  );
  await proxy.close();
  await assert.rejects(() => proxy.acquire(allowAll()), /shut down/u);
});

// ---------------------------------------------------------------------------------------------
// Real sandbox-exec (macOS)

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const skip = supported ? false : "macOS sandbox-exec is not available";

let base: string;
let adapter: NodeExecutionAdapter;

before(async () => {
  if (!supported) return;
  base = await mkdtemp(join(tmpdir(), "orvlet-sbx-proxy-"));
  adapter = new NodeExecutionAdapter({ outputRootDir: join(base, "exec") });
});

after(async () => {
  if (!supported) return;
  await adapter.close?.();
  await rm(base, { recursive: true, force: true });
});

function runAllowlist(command: string, networkAccess: ExecutionNetworkAccessPort): Promise<ExecutionResult> {
  const request: ExecutionRequest = {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: base,
    timeoutMs: 60_000,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    sandbox: { enabled: true, enforcement: { mode: "workspace-write", network: "allowlist", workspaceRoot: base } },
  };
  return adapter.run(request, { networkAccess });
}

function output(result: ExecutionResult): string {
  return `${result.stdout.text}\n${result.stderr.text}`;
}

test("sandbox-exec: curl through the proxy reaches an allowed host; a denied host fails", { skip }, async () => {
  const asked: string[] = [];
  const access: ExecutionNetworkAccessPort = {
    decide: async (request) => {
      asked.push(request.host);
      return request.host === "127.0.0.1"
        ? { allowed: true, allowLocalAddress: true }
        : { allowed: false, refusal: "denied-by-user", message: `network access to ${request.host} was denied.` };
    },
  };
  const allowed = await runAllowlist(`/usr/bin/curl -sS -m 10 http://127.0.0.1:${upstreamPort}/via-proxy`, access);
  assert.equal(allowed.exitCode, 0, output(allowed));
  assert.match(output(allowed), /upstream-ok GET \/via-proxy/u);
  const denied = await runAllowlist("/usr/bin/curl -sS -m 10 https://example.com/", access);
  assert.notEqual(denied.exitCode, 0, output(denied));
  assert.match(output(denied), /403|CONNECT tunnel failed/u);
  assert.deepEqual(asked, ["127.0.0.1", "example.com"]);
});

test("sandbox-exec: tools that ignore the proxy variables cannot connect", { skip }, async () => {
  const access = allowAll();
  const direct = await runAllowlist(`/usr/bin/curl -sS -m 5 --noproxy '*' http://127.0.0.1:${upstreamPort}/direct`, access);
  assert.notEqual(direct.exitCode, 0, output(direct));
  assert.doesNotMatch(output(direct), /upstream-ok/u);
  const raw = await runAllowlist(
    `/usr/bin/python3 -c "import socket; socket.create_connection(('127.0.0.1', ${upstreamPort}), 5); print('connected')"`,
    access,
  );
  assert.notEqual(raw.exitCode, 0, output(raw));
  assert.doesNotMatch(output(raw), /connected/u);
  const nc = await runAllowlist(`/usr/bin/nc -z -w 3 127.0.0.1 ${upstreamPort} && echo open`, access);
  assert.doesNotMatch(output(nc), /\bopen\b/u);
  const dns = await runAllowlist("/usr/bin/curl -sS -m 5 --noproxy '*' https://example.com/", access);
  assert.notEqual(dns.exitCode, 0, output(dns));
});

test("sandbox-exec: without a decision port an allowlist command has no network", { skip }, async () => {
  const request: ExecutionRequest = {
    command: { mode: "shell", command: `/usr/bin/curl -sS -m 5 http://127.0.0.1:${upstreamPort}/`, shellProfile: "posix-bash" },
    cwd: base,
    timeoutMs: 60_000,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    sandbox: { enabled: true, enforcement: { mode: "workspace-write", network: "allowlist", workspaceRoot: base } },
  };
  const result = await adapter.run(request);
  assert.notEqual(result.exitCode, 0, output(result));
  assert.doesNotMatch(output(result), /upstream-ok/u);
});
