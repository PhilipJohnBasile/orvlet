import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createRequire } from "node:module";
// Private source preparation uses the public namespace with candidate bytes, not a native target.
const contract = await import("../packages/shared/src/orvlet-engine.ts");
const sharedOrigin = createRequire(new URL("../packages/desktop/package.json", import.meta.url)).resolve("@orvlet/shared/orvlet-engine");
mock.module(sharedOrigin, { namedExports: { ...contract } });
const { createOrvletEngineMainBridge } = await import("../packages/desktop/src/host/orvletEngineMainBridge.ts");
const { createOrvletEngineSupervisor } = await import("../packages/desktop/src/main/orvletEngine.ts");
const { createOrvletEngineSettingsOperations } = await import("../packages/services/src/model-provider/orvletEngineSettingsOperations.ts");
const status = contract.orvletEngineStatusSchema.parse({ state: "ready", memory: { budgetBytes: 512, availableBytes: 400, reservedBytes: 0, mlxActiveBytes: 4, mlxCacheBytes: 8, mlxPeakBytes: 12, physicalBytes: 1024, mlxMemoryLimitBytes: 256, mlxCacheLimitBytes: 128 }, conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false }, requestsServed: 0, requestsWaiting: 0, promptReuse: true, retainedPromptTokens: 33, lastReusedPromptTokens: 0, idleUnloadSeconds: 900 });

test("public Host bridge preserves actual deferred reply and refuses malformed disposition", async () => {
  const messages: Array<ReturnType<typeof contract.hostOrvletEngineRequestSchema.parse>> = [];
  const bridge = createOrvletEngineMainBridge({ postToMain: message => { messages.push(message); }, timeoutMs: 100 });
  try {
    const pending = bridge.clearMLXBufferCache!();
    assert.equal(messages.length, 1);
    assert.deepEqual(Object.keys(messages[0]).sort(), ["operation", "requestId", "type"]);
    assert.equal(messages[0].operation, "clearMLXBufferCache");
    bridge.handleResult({ type: "orvlet-engine-result", requestId: messages[0].requestId, ok: true, bufferCacheClear: { status, deferred: true } });
    assert.deepEqual(await pending, { status, deferred: true });
    const malformed = bridge.clearMLXBufferCache!();
    bridge.handleResult({ type: "orvlet-engine-result", requestId: messages[1].requestId, ok: true, bufferCacheClear: { status, deferred: "yes" } } as never);
    await assert.rejects(malformed);
  } finally { bridge.dispose(); }
});

test("remote service refuses; local service validates the native result without prompt-cache fallback", async () => {
  await assert.rejects(createOrvletEngineSettingsOperations().clearOrvletEngineMLXBufferCache(), /desktop/);
  let calls = 0;
  const service = createOrvletEngineSettingsOperations({ clearMLXBufferCache: async () => { calls++; return { status, deferred: false }; }, clearCache: () => { throw Error("Prompt clearing must not run"); } } as never);
  assert.deepEqual(await service.clearOrvletEngineMLXBufferCache(), { status, deferred: false });
  assert.equal(calls, 1);
  const malformed = createOrvletEngineSettingsOperations({ clearMLXBufferCache: async () => ({ deferred: false }) } as never);
  await assert.rejects(malformed.clearOrvletEngineMLXBufferCache());
});

function owner(response: () => Promise<unknown>) {
  let starts = 0;
  const requests: string[] = [];
  let exit: ((value: { expected: boolean; code: number; signal: null }) => void) | undefined;
  const supervisor = createOrvletEngineSupervisor({ executablePath: process.execPath, env: {}, logger: { info() {}, warn() {} }, engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }), startProcess: async () => {
    starts++;
    return { pid: 4242, port: 50001, version: "source-test", capabilities: [], request: async (method: string) => { requests.push(method); return method === "clearMLXBufferCache" ? response() : status; }, onStatus: () => () => {}, onDownloads: () => () => {}, onExit: (listener: typeof exit) => { exit = listener; return () => {}; }, stop: async () => { exit?.({ expected: true, code: 0, signal: null }); } } as never;
  } });
  return { supervisor, requests, starts: () => starts };
}

test("stopped Main operation never starts, running buffer clear never loads/unloads/prompts", async () => {
  const f = owner(async () => ({ status, deferred: false }));
  try {
    assert.equal(await f.supervisor.clearMLXBufferCache(), undefined);
    assert.equal(f.starts(), 0);
    await f.supervisor.start();
    assert.deepEqual(await f.supervisor.clearMLXBufferCache(), { status, deferred: false });
    assert.equal(f.requests.filter(x => x === "clearMLXBufferCache").length, 1);
    assert.equal(f.requests.some(x => ["clearCache", "load", "unload"].includes(x)), false);
  } finally { await f.supervisor.dispose(); }
});

test("owner change while native response is pending refuses old result", async () => {
  let resolve!: (value: unknown) => void;
  const delayed = new Promise(resolvePromise => { resolve = resolvePromise; });
  const f = owner(() => delayed);
  try {
    await f.supervisor.start();
    const pending = f.supervisor.clearMLXBufferCache();
    await f.supervisor.stop();
    resolve({ status, deferred: false });
    await assert.rejects(pending, /engine changed/);
  } finally { await f.supervisor.dispose(); }
});
