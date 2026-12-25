// Row 1495 (specs/url-provenance-admission.md, "DNS changes"): through the real protocol agent in
// Full access, a WebFetch of an admitted name (the user typed it) whose DNS answer changes from a
// public address to a private one (rebinding) reaches nothing on the private address. The name is
// resolved by the process's own `node:dns/promises` lookup, which this test replaces (no real
// resolver or network is used; changing the system resolver would need system settings). A local
// HTTP server on 127.0.0.1 stands for the private service and counts every request it receives.
// Every non-loopback TCP connect is recorded and refused at the socket handle. No proxy is configured: through a proxy the
// proxy resolves the name and Orvlet cannot check it (documented limit, not tested here).
// Run: pnpm exec tsx --test tests/url-provenance-dns-row1495.test.ts
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const FINAL = "Fixture finished.";
const PUBLIC_ADDRESS = "93.184.215.14";

test("row 1495: a DNS change from a public to a private address reaches nothing through the real agent", { timeout: 120_000 }, async () => {
  let received = 0;
  const privateService = createServer((_request, response) => {
    received += 1;
    response.end("private service");
  });
  privateService.listen(0, "127.0.0.1");
  await once(privateService, "listening");
  const port = (privateService.address() as { port: number }).port;
  const first = `http://rebind.example.test:${port}/first`;
  const second = `http://rebind.example.test:${port}/second`;

  // The resolver answers the public address first, then the private one (the name was rebound).
  const require = createRequire(import.meta.url);
  const dnsPromises = require("node:dns/promises") as { lookup: (...args: unknown[]) => Promise<unknown> };
  const originalLookup = dnsPromises.lookup;
  const lookups: Array<{ hostname: string; answer: string }> = [];
  dnsPromises.lookup = async (hostname: unknown, options: unknown) => {
    if (hostname !== "rebind.example.test") return originalLookup(hostname, options);
    const answer = lookups.length === 0 ? PUBLIC_ADDRESS : "127.0.0.1";
    lookups.push({ hostname, answer });
    const entry = { address: answer, family: 4 };
    return (options as { all?: boolean } | undefined)?.all ? [entry] : entry;
  };
  syncBuiltinESMExports();

  // Every TCP connect is checked at the socket handle, after any DNS lookup, so the address the
  // agent actually dials is recorded; anything outside loopback is refused before a packet is sent.
  const attempts: string[] = [];
  const { TCP } = (process as unknown as { binding(name: string): { TCP: { prototype: Record<string, (...args: unknown[]) => number> } } }).binding("tcp_wrap");
  const originalConnect4 = TCP.prototype.connect!;
  const originalConnect6 = TCP.prototype.connect6!;
  const ECONNREFUSED = -61;
  TCP.prototype.connect = function patched(this: unknown, ...args: unknown[]) {
    const address = String(args[1]);
    if (address !== "127.0.0.1") {
      attempts.push(`${address}:${String(args[2])}`);
      return ECONNREFUSED;
    }
    return originalConnect4.apply(this, args);
  };
  TCP.prototype.connect6 = function patched6(this: unknown, ...args: unknown[]) {
    const address = String(args[1]);
    if (address !== "::1") {
      attempts.push(`[${address}]:${String(args[2])}`);
      return ECONNREFUSED;
    }
    return originalConnect6.apply(this, args);
  };

  const proxyNames = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"];
  const savedProxy = Object.fromEntries(proxyNames.map((name) => [name, process.env[name]]));
  for (const name of proxyNames) delete process.env[name];

  let harness: ProtocolAgentHarness | undefined;
  const toolResults: string[] = [];
  let prompts = 0;
  try {
    const calls = [first, second];
    harness = await startProtocolAgent(
      (body, index): ModelStep => {
        const messages = (body as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
        const lastTool = [...messages].reverse().find((message) => message.role === "tool");
        if (index > 0) toolResults[index - 1] = JSON.stringify(lastTool?.content ?? null).slice(0, 600);
        const url = calls[index];
        return url ? { toolCall: { name: "WebFetch", arguments: { url, prompt: "Summarize." } } } : { text: FINAL };
      },
      { modelProperties: { contextWindow: 64_000, promptProfile: "full" } },
    );
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: `Read ${first} and then ${second}` });

    const start = Date.now();
    const done = () => harness!.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === FINAL && row.state === "complete");
    while (!done()) {
      assert.ok(Date.now() - start < 100_000, "timed out");
      for (const wire of harness.host.frames) {
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const snapshot = payload?.snapshot as { pendingInteractions?: unknown[] } | undefined;
        if (wire.topic === `conversation/${sessionId}` && snapshot?.pendingInteractions?.length) prompts += 1;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    console.log(JSON.stringify({ lookups, attempts, received, toolResults, prompts }, null, 2));
    // Both addresses came from the user, so neither asked; each fetch resolved the name once.
    assert.equal(prompts, 0, "the user's addresses run without asking");
    assert.deepEqual(lookups.map((lookup) => lookup.answer), [PUBLIC_ADDRESS, "127.0.0.1"]);
    // Before the change the agent connected to the checked public address (refused by this fixture).
    assert.deepEqual(attempts, [`${PUBLIC_ADDRESS}:${port}`]);
    // After the change nothing reached the private service and the model saw a refusal.
    assert.equal(received, 0, "no request reached the private address");
    assert.match(toolResults[1] ?? "", /egress|public|private|blocked|not allowed/iu, toolResults[1]);
  } finally {
    TCP.prototype.connect = originalConnect4;
    TCP.prototype.connect6 = originalConnect6;
    dnsPromises.lookup = originalLookup;
    syncBuiltinESMExports();
    for (const [name, value] of Object.entries(savedProxy)) if (value !== undefined) process.env[name] = value;
    privateService.close();
    await harness?.close();
  }
});
