// A per-request `ttl` and a control load's own residency, through the REAL native engine process and
// its loopback HTTP API (specs/orvlet-engine-runtime-parity.md, "Residency set at load or by a request").
// Opt-in: needs a built engine and a cached-model home with Qwen3-0.6B-4bit (MLX). Skipped otherwise.
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home> [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] \
//   pnpm exec tsx --test tests/engine-request-ttl-process.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const TOKEN = "cd".repeat(32);
const MLX = "mlx-community/Qwen3-0.6B-4bit";
const skip = !home ? "set ORVLET_ENGINE_TEST_MODEL_HOME" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

interface Slot {
  id: string;
  keepLoaded: boolean;
  idleUnloadSeconds: number;
  expiresAt?: number;
  selected: boolean;
}

async function api(port: number, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("a loading request's ttl expires its slot; a ttl on a resident slot is ignored; load sets residency", { skip, timeout: 300_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-request-ttl-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    // No engine-wide idle limit: any expiry comes from the slot's own residency.
    engineOptions: { home: home!, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  t.after(() => engine.stop());
  const listing = (await engine.request("listModels")) as { id: string }[];
  const model = listing.find((entry) => entry.id.startsWith(MLX))?.id;
  assert.ok(model, `cached model required: ${listing.map((entry) => entry.id).join(", ")}`);
  const slots = async () => (await engine.request("loadedModels")) as Slot[];
  const chat = async (path: string, body: Record<string, unknown>) => {
    const reply = await api(engine.port, path, body);
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
  };
  const messages = [{ role: "user", content: "Say hi." }];

  // 1. A request that loads the model with ttl 3: the slot gets 3 s and unloads on its own.
  await chat("/v1/chat/completions", { model, max_tokens: 4, temperature: 0, messages, ttl: 3 });
  const finished = Date.now();
  const [loaded] = await slots();
  assert.equal(loaded?.idleUnloadSeconds, 3);
  assert.ok(loaded?.expiresAt, "the slot has a deadline");
  const ps = (await api(engine.port, "/api/ps")).json.models as { name: string; expires_at?: string }[];
  assert.ok(ps.some((entry) => entry.name === model && entry.expires_at), "/api/ps reports the expiry");
  while ((await slots()).length > 0 && Date.now() - finished < 30_000) await sleep(100);
  const goneAfter = Date.now() - finished;
  t.diagnostic(`the ttl-loaded slot left ${goneAfter} ms after its request (ttl 3000 ms)`);
  assert.ok(goneAfter >= 2_700 && goneAfter <= 5_000, `unexpected expiry time ${goneAfter} ms`);

  // 2. Loaded explicitly (no limit), then a request with ttl 2 on the resident slot: ignored.
  await engine.request("load", { model });
  assert.equal((await slots())[0]?.expiresAt, undefined, "no idle limit after a plain load");
  await chat("/v1/messages", { model, max_tokens: 4, messages, ttl: 2 });
  await sleep(3_500);
  const kept = await slots();
  assert.equal(kept.length, 1, "the resident slot ignored the request's ttl");
  assert.equal(kept[0]?.idleUnloadSeconds, 0);

  // 3. A control load's own residency: pinned, then an idle time of its own.
  await engine.request("load", { model, keepLoaded: true });
  assert.equal((await slots())[0]?.keepLoaded, true);
  await engine.request("unload");
  await engine.request("load", { model, idleUnloadSeconds: 2 });
  const timed = (await slots())[0];
  assert.equal(timed?.idleUnloadSeconds, 2);
  assert.equal(timed?.keepLoaded, false);
  const loadedAt = Date.now();
  while ((await slots()).length > 0 && Date.now() - loadedAt < 30_000) await sleep(100);
  assert.ok(Date.now() - loadedAt <= 4_500, "the load's own idle time unloads the slot");

  // 4. The Responses route forwards ttl, and a bad ttl is a 400 on every route.
  const responses = await api(engine.port, "/v1/responses", { model, input: "Say hi.", max_output_tokens: 4, ttl: 2, store: false });
  assert.equal(responses.status, 200, JSON.stringify(responses.json));
  assert.equal((await slots())[0]?.idleUnloadSeconds, 2, "the Responses request loaded the slot with its ttl");
  for (const [path, body] of [
    ["/v1/chat/completions", { model, messages, ttl: -1 }],
    ["/v1/messages", { model, max_tokens: 4, messages, ttl: "60" }],
    ["/v1/responses", { model, input: "x", ttl: 86_401 }],
    ["/api/v1/chat", { model, input: "x", ttl: 1.5 }],
  ] as const) {
    assert.equal((await api(engine.port, path, body)).status, 400, `${path} refuses a bad ttl`);
  }
  await engine.request("unload");
});
