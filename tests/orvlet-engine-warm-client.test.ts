import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { orvletEngineWarmRequestSchema, orvletEngineWarmReceiptSchema, type HostOrvletEngineRequest } from "../packages/shared/src/orvlet-engine.ts";
import { createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.ts";
import { createOrvletEngineSettingsOperations } from "../packages/services/src/model-provider/orvletEngineSettingsOperations.ts";

const input = { model: "test-model", prompt: "Reusable prefix", cacheKey: "explicit-prefix" };
const receipt = { object: "orvlet.cache_warm", model: input.model, partition: "pc-0123456789abcdef", prompt_tokens: 12, cached_tokens: 0, kept_tokens: 12, output_tokens: 0 };

test("warm request bounds and receipt require zero generated output", () => {
  assert.deepEqual(orvletEngineWarmRequestSchema.parse(input), input);
  for (const patch of [{ prompt: "" }, { cacheKey: "é".repeat(129) }, { prompt: "é".repeat(131073) }, { url: "https://example.com" }]) {
    assert.equal(orvletEngineWarmRequestSchema.safeParse({ ...input, ...patch }).success, false);
  }
  assert.equal(orvletEngineWarmReceiptSchema.safeParse({ ...receipt, output_tokens: 1 }).success, false);
});

test("settings service and Host bridge admit one explicit warm action", async () => {
  const sent: HostOrvletEngineRequest[] = [];
  const bridge = createOrvletEngineMainBridge({ postToMain: (message) => sent.push(message) });
  const operations = createOrvletEngineSettingsOperations(bridge);
  const pending = operations.warmOrvletEngineCache(input);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.operation, "warmCache");
  assert.deepEqual(sent[0]!.warmCache, input);
  bridge.handleResult({ type: "orvlet-engine-result", requestId: sent[0]!.requestId, ok: true, warmed: receipt });
  assert.deepEqual(await pending, receipt);
  bridge.dispose();
});

test("Main warms only its current owned loopback process and rejects stale results", async () => {
  let code = 200, result = receipt, held: (() => void) | undefined;
  let hold = false, received: (() => void) | undefined;
  const bodies: Record<string, unknown>[] = [];
  const headers: string[] = [];
  const server = createServer(async (request, response) => {
    assert.equal(request.url, "/orvlet/cache/warm");
    headers.push(request.headers.authorization ?? "");
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    received?.();
    const send = () => { response.writeHead(code, { "Content-Type": "application/json" }); response.end(JSON.stringify(result)); };
    if (hold) held = send; else send();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let starts = 0;
  let exited: ((exit: { code: number; signal: null; expected: boolean }) => void) | undefined;
  const port = (server.address() as { port: number }).port;
  const supervisor = createOrvletEngineSupervisor({ executablePath: process.execPath, env: {}, logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 0, promptReuse: true }), startProcess: async () => {
      starts += 1;
      return { pid: 123, port, version: "test", capabilities: [], accessToken: "owned-secret",
        request: async () => undefined, onStatus: () => () => {}, onDownloads: () => () => {}, onExit: (listener) => { exited = listener; return () => {}; }, stop: async () => { exited?.({ code: 0, signal: null, expected: true }); } };
    } });
  try {
    await assert.rejects(supervisor.warmCache(input), /not running/u);
    assert.equal(starts, 0);
    await supervisor.start();
    assert.deepEqual(await supervisor.warmCache(input), receipt);
    assert.equal(headers[0], "Bearer owned-secret");
    // No max_tokens: the engine parses the warm body like a chat body and refuses max_tokens 0 (HTTP 400).
    assert.deepEqual(bodies[0], { model: input.model, messages: [{ role: "user", content: input.prompt }], prompt_cache_key: input.cacheKey });
    result = { ...receipt, output_tokens: 1 };
    await assert.rejects(supervisor.warmCache(input), /invalid.*receipt/u);
    result = receipt; code = 400;
    await assert.rejects(supervisor.warmCache(input), /HTTP 400/u);
    code = 200; hold = true;
    const arrived = new Promise<void>((resolve) => { received = resolve; });
    const stale = supervisor.warmCache(input);
    await arrived;
    await supervisor.stop();
    held!();
    await assert.rejects(stale, /engine changed/u);
  } finally { await supervisor.dispose(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
