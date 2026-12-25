// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/credential-broker.test.ts
// specs/credential-broker.md: a real sandbox-exec command (network allowlist) calls its broker URL;
// the proxy forwards to a local HTTP server with the stored secret in the configured header. The
// command's environment, arguments and output never contain the secret, the service's own
// Authorization header from the command is replaced, and a path cannot leave the broker's base.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionNetworkAccessPort, ExecutionRequest, ExecutionResult } from "@orvlet/contracts";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";
import {
  brokerUpstreamUrl,
  parseBrokerRequestTarget,
  setCredentialBrokerSecretProvider,
} from "../../src/sandbox/credential-broker-route.ts";

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const skip = supported ? false : "macOS sandbox-exec is not available";
const SECRET = "sk-live-broker-secret-7f3a";

let base: string;
let adapter: NodeExecutionAdapter;
let upstream: Server;
let upstreamPort: number;
const seen: { url?: string; method?: string; headers: IncomingHttpHeaders; body: string }[] = [];

before(async () => {
  if (!supported) return;
  base = await mkdtemp(join(tmpdir(), "orvlet-broker-"));
  adapter = new NodeExecutionAdapter({ outputRootDir: join(base, "exec") });
  upstream = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      seen.push({ url: request.url, method: request.method, headers: request.headers, body });
      response.writeHead(200, { "content-type": "text/plain", "x-service": "ok" });
      response.end(`service-ok ${request.method} ${request.url}`);
    });
  });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  upstreamPort = (upstream.address() as { port: number }).port;
  setCredentialBrokerSecretProvider(async (name) => (name === "svc" ? SECRET : undefined));
});

after(async () => {
  if (!supported) return;
  setCredentialBrokerSecretProvider(undefined);
  await adapter.close?.();
  upstream.close();
  await rm(base, { recursive: true, force: true });
});

// The broker call itself never asks: only other hosts reach the decision port, which refuses them.
const refuseEverything: ExecutionNetworkAccessPort = {
  decide: async (request) => ({ allowed: false, refusal: "blocked-by-allowlist", message: `${request.host} is not allowed.` }),
};

function run(command: string): Promise<ExecutionResult> {
  const request: ExecutionRequest = {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: base,
    timeoutMs: 60_000,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    sandbox: {
      enabled: true,
      enforcement: {
        mode: "workspace-write",
        network: "allowlist",
        workspaceRoot: base,
        credentialBrokers: [
          { name: "svc", url: `http://127.0.0.1:${upstreamPort}/api`, header: "Authorization", format: "Bearer {secret}" },
        ],
      },
    },
  };
  return adapter.run(request, { networkAccess: refuseEverything });
}

const output = (result: ExecutionResult) => `${result.stdout.text}\n${result.stderr.text}`;

test("the proxy adds the secret; the command sees only its broker URL", { skip, timeout: 60_000 }, async () => {
  const result = await run(
    [
      'echo "url=$ORVLET_BROKER_SVC_URL"',
      "env > env.txt",
      'echo "$0 $*" >> env.txt',
      '/usr/bin/curl -sS -m 10 -X POST -H "Authorization: Bearer from-command" -H "Content-Type: application/json" -d \'{"q":1}\' "$ORVLET_BROKER_SVC_URL/v1/items?limit=2"; echo',
      'grep -c "sk-live" env.txt || true',
    ].join("; "),
  );
  assert.equal(result.exitCode, 0, output(result));
  const text = output(result);
  assert.match(text, /url=http:\/\/orvlet:[0-9a-f]{48}@127\.0\.0\.1:\d+\/__orvlet_broker\/svc/u);
  assert.match(text, /service-ok POST \/api\/v1\/items\?limit=2/u);
  assert.doesNotMatch(text, /sk-live/u, "the output never contains the secret");
  assert.match(text, /(^|\n)0\s*$/u, `the command's environment and arguments do not contain the secret: ${text}`);
  const last = seen.at(-1)!;
  assert.equal(last.headers.authorization, `Bearer ${SECRET}`, "the proxy replaced the command's own header");
  assert.equal(last.body, '{"q":1}');
  assert.equal(last.headers["content-type"], "application/json");
});

test("a path that leaves the base, an unknown broker and a missing secret are refused", { skip, timeout: 60_000 }, async () => {
  const before = seen.length;
  const result = await run(
    [
      '/usr/bin/curl -sS -m 10 --path-as-is "$ORVLET_BROKER_SVC_URL/../admin"; echo',
      '/usr/bin/curl -sS -m 10 "${ORVLET_BROKER_SVC_URL%/svc}/other/x"; echo',
    ].join("; "),
  );
  const text = output(result);
  // `..` is resolved by the URL parser (absolute form) or refused (origin form): never the service.
  assert.match(text, /may not leave the broker's base path|no broker named admin/u);
  assert.match(text, /no broker named other/u);
  assert.equal(seen.length, before, "nothing reached the service");

  setCredentialBrokerSecretProvider(async () => undefined);
  try {
    const missing = await run('/usr/bin/curl -sS -m 10 "$ORVLET_BROKER_SVC_URL/x"');
    assert.match(output(missing), /no secret is stored for svc/u);
    assert.equal(seen.length, before);
  } finally {
    setCredentialBrokerSecretProvider(async (name) => (name === "svc" ? SECRET : undefined));
  }
});

test("percent-encoded dot segments, slashes and backslashes cannot leave the base path", () => {
  const rule = { url: "https://api.tracker.example/v2" };
  for (const target of [
    "/__orvlet_broker/tracker/%2e%2e/admin",
    "/__orvlet_broker/tracker/%2E%2E/admin",
    "/__orvlet_broker/tracker/.%2E/%2e%2e/admin?x=1",
    "/__orvlet_broker/tracker/..%5cadmin",
    "/__orvlet_broker/tracker/..%2fadmin",
    "/__orvlet_broker/tracker/%2e/x",
    "/__orvlet_broker/tracker/%zz",
  ]) {
    const parsed = parseBrokerRequestTarget(target, 1234);
    assert.ok(parsed, target);
    assert.equal(brokerUpstreamUrl(rule, parsed.path), undefined, target);
  }
  assert.equal(brokerUpstreamUrl(rule, "/items/a%20b?limit=2")?.href, "https://api.tracker.example/v2/items/a%20b?limit=2");
  assert.equal(brokerUpstreamUrl({ url: "https://api.tracker.example/" }, "/x")?.href, "https://api.tracker.example/x");
});

test("an encoded dot segment sent by a sandboxed command never reaches the service", { skip, timeout: 60_000 }, async () => {
  const before = seen.length;
  const result = await run('/usr/bin/curl -sS -m 10 --path-as-is "$ORVLET_BROKER_SVC_URL/%2e%2e/admin"; echo');
  assert.match(output(result), /may not leave the broker's base path|no broker named/u);
  assert.equal(seen.length, before, "nothing reached the service");
});
