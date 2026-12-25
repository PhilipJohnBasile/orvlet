import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import https, { request, type RequestOptions } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import type { TLSSocket } from "node:tls";
import type { MilestoneSource } from "@orvlet/shared/mcp-events-publisher";
import { createRemoteControlCertificate } from "../src/remote-control/remoteControlCertificate.js";
import { McpWebhookSinkManager } from "../src/mcp-events/mcpWebhookSinkManager.js";
import { MilestoneHub } from "../src/mcp-events/milestoneHub.js";

const host = "hooks.example.test";
const name = "task.run_settled";
const ipv4 = { address: "93.184.216.34", family: 4 };
const ipv6 = { address: "2606:4700:4700::1111", family: 6 };
const local = { address: "127.0.0.1", family: 4 };

function isolateHttps(t: TestContext, intercept: (url: URL, options: RequestOptions, receive: (res: IncomingMessage) => void) => ReturnType<typeof request>) {
  // Keep the production URL and TLS options, but forbid any network route to a public address.
  const guarded = t.mock.method(https, "request", intercept as typeof request);
  t.after(() => { guarded.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  assert.equal(request, guarded);
}

function setup(t: TestContext, url: string) {
  const controller = new AbortController();
  const hub = new MilestoneHub(2);
  t.after(() => { controller.abort(); hub.close(); });
  const secret = randomBytes(32);
  const read = { name, cursor: null, delivery: { url, secret: "whsec_" + secret.toString("base64") } } as const;
  const grant = {
    id: "grant", clientName: "Outside reader", workspaces: ["/owned"],
    signal: controller.signal, expiresAt: Date.now() + 60_000,
  };
  const approve = async (manager: McpWebhookSinkManager) => {
    const pending = await manager.subscribe(read, grant, controller.signal);
    assert.equal(pending.kind, "approval");
    assert.equal(manager.decide(pending.requestId, true), true);
  };
  return { hub, secret, read, grant, approve };
}

test("verification refuses empty, mixed, private and malformed DNS answers before connecting", async (t) => {
  let attempts = 0;
  isolateHttps(t, () => { attempts++; throw new Error("unexpected HTTPS request"); });
  const origin = "https://" + host;
  const { hub, grant, read, approve } = setup(t, origin + "/callback");
  for (const answer of [
    [], [ipv4, local], [ipv6, { address: "fd00::1", family: 6 }], [{ address: "::ffff:127.0.0.1", family: 6 }],
    [{ address: "169.254.169.254", family: 4 }], [{ address: ipv4.address, family: 6 }], [{ address: "invalid", family: 0 }],
  ]) {
    const manager = new McpWebhookSinkManager(hub, {
      testLoopbackOrigin: origin, // A test HTTP origin must never exempt a DNS name from checks.
      resolveAddresses: async () => answer,
    });
    await approve(manager);
    await assert.rejects(manager.subscribe(read, grant, grant.signal), {
      code: -32027, data: { reason: "connection_refused" },
    });
  }
  assert.equal(attempts, 0);
});

test("each signed HTTPS POST pins a fresh public answer, keeps SNI and stops on rebinding", { timeout: 10_000 }, async (t) => {
  const certificate = await createRemoteControlCertificate(host);
  const server = https.createServer({ key: certificate.privateKeyPem, cert: certificate.certificatePem });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const bound = server.address();
  assert.ok(bound && typeof bound === "object");
  const url = new URL("https://" + host + ":" + bound.port + "/callback");
  const { hub, grant, secret, read, approve } = setup(t, url.href);
  const received: string[] = [];
  server.on("request", async (req, res) => {
    assert.equal((req.socket as TLSSocket).servername, host);
    assert.equal(req.headers.host, url.host);
    assert.equal(req.url, url.pathname);
    assert.equal(req.method, "POST");
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const signed = [req.headers["webhook-id"], req.headers["webhook-timestamp"], raw].join(".");
    const expected = "v1," + createHmac("sha256", secret).update(signed).digest("base64");
    assert.ok(req.headers["webhook-signature"] === expected);
    const parsed = JSON.parse(raw);
    received.push(parsed.type ?? parsed.data.id);
    res.end(JSON.stringify({ challenge: parsed.challenge }));
  });

  const pinned: LookupAddress[] = [];
  let latest: LookupAddress[] = [];
  const nativeRequest = https.request;
  isolateHttps(t, (target, options, receive) => {
    assert.equal(target.href, url.href);
    assert.equal(options.agent, false);
    assert.equal(options.servername, host);
    assert.equal(options.rejectUnauthorized, true);
    // Mutating the resolver's object after validation must not change the address pin.
    if (latest[0]) Object.assign(latest[0], local);
    const pin = options.lookup;
    assert.ok(pin);
    return nativeRequest(target, {
      ...options,
      ca: certificate.certificatePem,
      lookup: (hostname, flags, callback) => {
        assert.equal(hostname, host);
        // Exercise the same pin in both forms of Node's socket lookup. Only the last hop
        // is redirected to the disposable TLS receiver, without changing Host or SNI.
        pin(hostname, { all: false }, (error, address, family) => {
          assert.ifError(error);
          assert.ok(typeof address === "string" && family);
          pinned.push({ address, family });
        });
        pin(hostname, { all: true }, (error, addresses) => {
          assert.ifError(error);
          assert.deepEqual(addresses, [pinned.at(-1)]);
          if (flags.all) callback(null, [local]);
          else callback(null, local.address, local.family);
        });
      },
    }, receive);
  });

  const answers = [[ipv4, ipv6], [ipv6, ipv4], [ipv4], [ipv6, local]];
  const resolved: string[] = [];
  const stopped = Promise.withResolvers<void>();
  const source: MilestoneSource = {
    poll: hub.poll.bind(hub),
    follow(query, scope, signal) {
      signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      return hub.follow(query, scope, signal);
    },
  };
  const manager = new McpWebhookSinkManager(source, {
    async resolveAddresses(hostname) {
      resolved.push(hostname);
      latest = (answers.shift() ?? []).map((answer) => ({ ...answer }));
      return latest;
    },
  });
  await approve(manager);
  assert.equal(resolved.length, 0);
  const subscription = await manager.subscribe(read, grant, grant.signal);
  assert.equal(subscription.kind, "active");
  // Overflow before delivery starts. The gap and both events each require another address check.
  for (const id of ["evicted", "first", "blocked"]) {
    assert.equal(hub.publish({ workspacePath: "/owned" }, name, {
      id, projectId: "project", taskId: "task", runId: id, child: false,
      occurredAt: new Date().toISOString(), outcome: "completed",
    }), true);
  }
  subscription.start();
  await stopped.promise;
  assert.deepEqual(resolved, [host, host, host, host]);
  assert.deepEqual(pinned, [ipv4, ipv6, ipv4]);
  assert.deepEqual(received, ["verification", "gap", "first"]);
  assert.throws(() => manager.unsubscribe({ name, delivery: { url: url.href } }, grant), { code: -32023 });
});
