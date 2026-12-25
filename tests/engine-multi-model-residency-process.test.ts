// Several chat models resident at once, with per-model pinning and idle time, through the REAL native
// engine process and its loopback HTTP API (specs/orvlet-engine-runtime-parity.md, "Residency").
// Opt-in: needs a built engine and a cached-model home with Qwen3-0.6B-4bit (MLX) and
// Llama-3.2-1B-Instruct GGUF. Skipped otherwise.
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home> [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] \
//   pnpm exec tsx --test tests/engine-multi-model-residency-process.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const TOKEN = "ab".repeat(32);
const MLX = "mlx-community/Qwen3-0.6B-4bit";
const GGUF = "bartowski/Llama-3.2-1B-Instruct-GGUF/";
const skip = !home ? "set ORVLET_ENGINE_TEST_MODEL_HOME" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

async function api(port: number, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}

const resident = async (port: number): Promise<string[]> =>
  ((await api(port, "/api/ps")).json.models as { name: string }[]).map((entry) => entry.name).sort();

test("two chat models stay resident together; the unpinned one expires on its own idle time while the pinned one stays", { skip, timeout: 240_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-residency-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const probe = await startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    engineOptions: { home: home!, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  const listing = (await probe.request("listModels")) as { id: string }[];
  await probe.stop();
  const mlx = listing.find((model) => model.id.startsWith(MLX))?.id;
  const gguf = listing.find((model) => model.id.startsWith(GGUF))?.id;
  assert.ok(mlx && gguf, `cached models required: ${listing.map((model) => model.id).join(", ")}`);

  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    engineOptions: {
      home: home!,
      stateDirectory: state,
      promptReuse: false,
      idleUnloadSeconds: 0,
      presets: [
        { alias: "pinned-mlx", model: mlx, keepLoaded: true, idleUnloadSeconds: 2 },
        { alias: "expiring-gguf", model: gguf, idleUnloadSeconds: 3 },
      ],
    },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  t.after(() => engine.stop());
  const port = engine.port;

  // Load both through the real API (a chat request loads on demand) and answer from each.
  const chat = async (model: string) => {
    const reply = await api(port, "/v1/chat/completions", { model, max_tokens: 8, temperature: 0, messages: [{ role: "user", content: "Say hi." }] });
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    assert.ok(reply.json.choices[0].message, "a real completion came back");
  };
  await chat("pinned-mlx");
  await chat("expiring-gguf");
  const ggufLastUsed = Date.now();
  assert.deepEqual(await resident(port), [gguf, mlx].sort(), "both models are resident at the same time");
  const models = (await api(port, "/v1/models")).json.data as { id: string; loaded?: boolean }[];
  for (const id of [mlx, gguf]) assert.equal(models.find((model) => model.id === id)?.loaded, true, `${id} is marked loaded`);

  // Switching back to the first model does not evict the second.
  await chat("pinned-mlx");
  assert.equal((await resident(port)).length, 2);

  // The unpinned model expires on its own 3 s idle time (counted from its last request, not from the
  // other model's); the pinned one outlives its 2 s time.
  const deadline = Date.now() + 30_000;
  while ((await resident(port)).includes(gguf) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
  const goneAfterMs = Date.now() - ggufLastUsed;
  t.diagnostic(`unpinned model left ${goneAfterMs} ms after its last request (idle time 3000 ms)`);
  assert.ok(goneAfterMs >= 2_800, `left too early: ${goneAfterMs} ms`);
  assert.ok(goneAfterMs <= 4_500, `left too late: ${goneAfterMs} ms`);
  assert.deepEqual(await resident(port), [mlx], "only the pinned model remains");
  await new Promise((done) => setTimeout(done, 3_000));
  assert.deepEqual(await resident(port), [mlx], "the pinned model has no idle expiry");
  await chat("pinned-mlx");
  await chat("expiring-gguf");
  assert.equal((await resident(port)).length, 2, "an expired model reloads on its next request");
});

test("Clear cache reaches every resident model in the real engine process", { skip, timeout: 240_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-residency-clear-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    engineOptions: { home: home!, stateDirectory: state, promptReuse: true, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  t.after(() => engine.stop());
  const listing = (await engine.request("listModels")) as { id: string }[];
  const mlx = listing.find((model) => model.id.startsWith(MLX))?.id;
  const gguf = listing.find((model) => model.id.startsWith(GGUF))?.id;
  assert.ok(mlx && gguf);
  const system = Array.from({ length: 24 }, (_, index) => `Rule ${index + 1}: answer briefly in plain English and keep the response factual.`).join(" ");
  const cached = async (model: string): Promise<number> => {
    const reply = await api(engine.port, "/v1/chat/completions", {
      model, max_tokens: 8, temperature: 0,
      messages: [{ role: "system", content: system }, { role: "user", content: "What is 2 + 2? Answer with one number." }],
    });
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    return reply.json.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  };
  for (const model of [mlx, gguf]) {
    await cached(model);
    assert.ok((await cached(model)) > 0, `${model} reuses its own kept prompt`);
  }
  assert.deepEqual(await resident(engine.port), [gguf, mlx].sort());
  const clear = await api(engine.port, "/orvlet/cache/clear", {});
  assert.equal(clear.status, 200);
  assert.ok(clear.json.cleared >= 2, `Clear counted every resident model's cache: ${JSON.stringify(clear.json)}`);
  for (const model of [mlx, gguf]) assert.equal(await cached(model), 0, `Clear reached ${model}`);
});
