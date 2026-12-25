import assert from "node:assert/strict";
import test from "node:test";
import { createOrvletEngineApiAccess } from "../packages/desktop/src/main/orvletEngineApi.ts";
import type { OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.ts";
import { createOrvletEngineSettingsOperations } from "../packages/services/src/model-provider/orvletEngineSettingsOperations.ts";
import type { HostOrvletEngineRequest, OrvletEngineSupervisorState } from "../packages/shared/src/orvlet-engine.ts";
import { orvletEngineApiSnapshotSchema } from "../packages/shared/src/orvlet-engine-api.ts";

const token = "a".repeat(64);
const processFixture = () => ({ port: 43123, version: "test", capabilities: ["openai-chat", "anthropic-messages", "embeddings"] }) as unknown as OrvletEngineProcess;
const catalog = { object: "list", data: [
  { id: "qwen/alias", alias_of: "qwen/model", capabilities: ["chat"], loaded: true, format: "mlx" },
  { id: "bge/encoder", capabilities: ["embeddings"], loaded: false },
] };
const reply = (path: string) => Response.json(path === "/v1/models" ? catalog : path === "/health"
  ? { status: "ok", service: "orvlet-engine", version: "test" } : { version: "test" });
function setup() {
  let current: { process: OrvletEngineProcess; token: string; generation: number } | null = { process: processFixture(), token, generation: 1 };
  let state: OrvletEngineSupervisorState = { process: "running", generation: 1 };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let transport = async (url: string) => reply(new URL(url).pathname);
  const access = createOrvletEngineApiAccess({ current: () => current, state: () => state,
    fetch: (async (url, init) => { calls.push({ url: String(url), init }); return transport(String(url)); }) as typeof fetch });
  return { access, calls, setCurrent: (value: typeof current) => { current = value; },
    setState: (value: typeof state) => { state = value; }, setTransport: (value: typeof transport) => { transport = value; } };
}

test("stopped snapshots and stale key reads do not start a process or perform network reads", async () => {
  const f = setup(); f.setCurrent(null); f.setState({ process: "stopped", generation: 1 });
  assert.deepEqual(await f.access.apiSnapshot(), { process: "stopped", generation: 1 });
  await assert.rejects(f.access.apiKey("00000000-0000-4000-8000-000000000001"), /no longer current/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(createOrvletEngineSettingsOperations().getOrvletEngineApiSnapshot(), /desktop app/);
});

test("snapshot uses authenticated bounded loopback reads, preserves aliases and only real encoder capabilities", async () => {
  const f = setup(), snapshot = await f.access.apiSnapshot();
  assert.equal(snapshot.process, "running");
  if (snapshot.process !== "running") return;
  assert.deepEqual(snapshot.models, catalog.data);
  assert.deepEqual(snapshot.protocols, ["openai", "anthropic", "ollama"]);
  assert.equal(snapshot.health, true);
  assert.equal(JSON.stringify(snapshot).includes(token), false);
  assert.equal((await f.access.apiKey(snapshot.epoch)).token, token);
  assert.equal((await f.access.apiSnapshot()).process, "running");
  assert.equal(f.calls.length, 6);
  for (const call of f.calls) {
    assert.equal(new URL(call.url).origin, "http://127.0.0.1:43123");
    assert.equal(call.init?.redirect, "error");
    assert.equal(call.init?.method, "GET");
    assert.equal(new Headers(call.init?.headers).get("Authorization"), `Bearer ${token}`);
    assert.ok(call.init?.signal);
  }
  f.setCurrent({ process: processFixture(), token: "b".repeat(64), generation: 2 });
  await assert.rejects(f.access.apiKey(snapshot.epoch), /no longer current/);
  const next = await f.access.apiSnapshot();
  assert.notEqual(next.process === "running" && next.epoch, snapshot.epoch);
});

test("optional absent routes are omitted, malformed and oversized responses fail closed", async () => {
  const f = setup();
  f.setTransport(async (url) => new URL(url).pathname === "/v1/models" ? reply("/v1/models") : new Response(null, { status: 404 }));
  const snapshot = await f.access.apiSnapshot();
  assert.equal(snapshot.process === "running" && snapshot.health, false);
  assert.deepEqual(snapshot.process === "running" && snapshot.protocols, ["openai", "anthropic"]);
  f.setTransport(async () => Response.json({ invalid: true }));
  await assert.rejects(f.access.apiSnapshot());
  f.setTransport(async () => new Response("x".repeat(2 * 1024 * 1024 + 1)));
  await assert.rejects(f.access.apiSnapshot(), /exceeded 2 MiB/);
  f.setTransport(async () => new Response(null, { status: 401 }));
  await assert.rejects(f.access.apiSnapshot(), /401/);
});

test("replacement during fetch and during response body read cannot publish a stale endpoint", async () => {
  for (const inBody of [false, true]) {
    const f = setup(); let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    f.setTransport(async (url) => {
      if (new URL(url).pathname !== "/v1/models") return reply(new URL(url).pathname);
      if (!inBody) { await pending; return reply("/v1/models"); }
      return new Response(new ReadableStream({ async start(controller) {
        await pending; controller.enqueue(new TextEncoder().encode(JSON.stringify(catalog))); controller.close();
      } }));
    });
    const promise = f.access.apiSnapshot();
    await Promise.resolve();
    f.setCurrent({ process: processFixture(), token: "b".repeat(64), generation: 2 });
    release();
    await assert.rejects(promise, /restarted/);
  }
});

test("snapshot origins accept port 80 and refuse external origins, invalid ports and accidental tokens", async () => {
  const snapshot = await setup().access.apiSnapshot();
  for (const port of [1, 80, 65535]) assert.equal(orvletEngineApiSnapshotSchema.safeParse({ ...snapshot, origin: `http://127.0.0.1:${port}` }).success, true);
  for (const origin of ["http://127.0.0.1:0", "http://127.0.0.1:65536", "https://example.com:443", "http://localhost:80", "http://127.0.0.1:80/path"])
    assert.equal(orvletEngineApiSnapshotSchema.safeParse({ ...snapshot, origin }).success, false);
  assert.equal(orvletEngineApiSnapshotSchema.safeParse({ ...snapshot, token }).success, false);
});

test("Host bridge uses distinct validated snapshot and expected-epoch key operations", async () => {
  const messages: HostOrvletEngineRequest[] = [];
  const bridge = createOrvletEngineMainBridge({ postToMain: (message) => { messages.push(message); } });
  try {
    const snapshot = await setup().access.apiSnapshot();
    assert.equal(snapshot.process, "running"); if (snapshot.process !== "running") return;
    const read = bridge.apiSnapshot!();
    assert.equal(messages.at(-1)?.operation, "apiSnapshot");
    bridge.handleResult({ type: "orvlet-engine-result", requestId: messages.at(-1)!.requestId, ok: true, apiSnapshot: snapshot });
    assert.deepEqual(await read, snapshot);
    const key = bridge.apiKey!(snapshot.epoch);
    assert.equal(messages.at(-1)?.operation, "apiKey"); assert.equal(messages.at(-1)?.apiEpoch, snapshot.epoch);
    bridge.handleResult({ type: "orvlet-engine-result", requestId: messages.at(-1)!.requestId, ok: true, apiKey: { epoch: snapshot.epoch, token } });
    assert.deepEqual(await key, { epoch: snapshot.epoch, token });
    const malformed = bridge.apiSnapshot!();
    bridge.handleResult({ type: "orvlet-engine-result", requestId: messages.at(-1)!.requestId, ok: true, apiSnapshot: { ...snapshot, origin: "https://remote.example" } as never });
    await assert.rejects(malformed, /cannot read|invalid/i);
  } finally { bridge.dispose(); }
});

test("loopback rotation admits one current epoch and refreshes Main without publishing the key", async () => {
  const nextToken = "b".repeat(64);
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let rotations = 0;
  const entry = {
    process: { ...processFixture(), request: async (method: string) => {
      assert.equal(method, "rotateAccessToken");
      rotations++;
      await waiting;
      return { token: nextToken };
    } } as OrvletEngineProcess, token, generation: 1,
  };
  const access = createOrvletEngineApiAccess({
    current: () => entry, state: () => ({ process: "running", generation: entry.generation }),
    replaceToken: (previous, next) => { assert.equal(previous, entry); entry.token = next; },
    fetch: (async (url, init) => {
      assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${entry.token}`);
      return reply(new URL(String(url)).pathname);
    }) as typeof fetch,
  });
  const before = await access.apiSnapshot();
  assert.equal(before.process, "running");
  const rotated = access.rotateAccessToken(before.epoch);
  await assert.rejects(access.rotateAccessToken(before.epoch), /no longer current/);
  await assert.rejects(access.apiKey(before.epoch), /no longer current/);
  release();
  const after = await rotated;
  assert.equal(after.process, "running");
  assert.notEqual(after.epoch, before.epoch);
  assert.equal(JSON.stringify(after).includes(nextToken), false);
  assert.equal((await access.apiKey(after.epoch)).token, nextToken);
  assert.equal(rotations, 1);
  await assert.rejects(access.apiKey(before.epoch), /no longer current/);
});

test("API examples and cache actions use fixed loopback targets and validate destructive receipts", async () => {
  const f = setup();
  const view = await f.access.apiSnapshot();
  assert.equal(view.process, "running");
  f.setTransport(async (url) => {
    switch (new URL(url).pathname) {
      case "/orvlet/cache/wipe":
        return Response.json({
          object: "orvlet.cache_wipe",
          memory: { zeroed_bytes: 64, kept_entries_dropped: 1, overwritten: false,
            skipped_shared: 1, skipped_noncontiguous: 0, skipped_in_use: 0, gguf_not_zeroed: 0 },
          disk: { files: 2, bytes: 4096, verified_zero: 1, failed: 1, shared: 0, overwritten_and_verified: false },
        }, { status: 500 });
      case "/orvlet/cache/slots/save_1/save":
        return Response.json({ object: "orvlet.cache_slot", name: "save_1", bytes: 1024, tokens: 5 });
      case "/v1/decisions":
      case "/v1/systemone":
      case "/orvlet/context/admit":
        return Response.json({ model: "fixture-model" });
      default: throw new Error("Unexpected route in fixture");
    }
  });
  for (const request of [
    { operation: "decisions", model: "fixture-model", prompt: "Is the light on?" },
    { operation: "systemone", model: "fixture-model", prompt: "Evaluate this state." },
    { operation: "context", model: "fixture-model", requiredContextTokens: 4096 },
  ] as const) {
    assert.match((await f.access.apiExample(view.epoch, request)).responseText, /fixture-model/);
    assert.equal(f.calls.at(-1)?.init?.method, "POST");
    assert.equal(new Headers(f.calls.at(-1)?.init?.headers).get("Authorization"), `Bearer ${token}`);
  }
  assert.equal((await f.access.cacheAction({ action: "saveSlot", name: "save_1", generation: 1 })).object, "orvlet.cache_slot");
  const wipe = await f.access.cacheAction({ action: "wipe", generation: 1 });
  assert.equal(wipe.object, "orvlet.cache_wipe");
  assert.equal(wipe.disk.failed, 1);
  await assert.rejects(f.access.cacheAction({ action: "wipe", generation: 0 }), /Engine changed/);
});

test("Provider Settings sends an epoch-bound rotation and validated cache action through its Host bridge", async () => {
  const messages: HostOrvletEngineRequest[] = [];
  const bridge = createOrvletEngineMainBridge({ postToMain: (message) => { messages.push(message); } });
  try {
    const view = await setup().access.apiSnapshot();
    assert.equal(view.process, "running");
    const service = createOrvletEngineSettingsOperations(bridge);
    const rotating = service.rotateOrvletEngineApiKey(view.epoch);
    assert.equal(messages.at(-1)?.apiEpoch, view.epoch);
    assert.equal(messages.at(-1)?.operation, "rotateAccessToken");
    bridge.handleResult({ type: "orvlet-engine-result", requestId: messages.at(-1)!.requestId, ok: true, apiSnapshot: view });
    assert.deepEqual(await rotating, view);

    const listing = service.runOrvletEngineCacheAction({ action: "listSlots", generation: view.generation });
    assert.deepEqual(messages.at(-1)?.cacheAction, { action: "listSlots", generation: view.generation });
    bridge.handleResult({ type: "orvlet-engine-result", requestId: messages.at(-1)!.requestId, ok: true, cacheResult: { object: "list", data: [] } });
    assert.deepEqual(await listing, { object: "list", data: [] });
  } finally { bridge.dispose(); }
});
