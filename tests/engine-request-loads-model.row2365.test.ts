// Row 2365: a local API request that names an installed but unloaded model loads it on demand, serves
// it, and releases it again, through the REAL native engine process and its loopback HTTP API
// (specs/orvlet-engine-runtime-parity.md, "Residency"). Opt-in:
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home with hub/models--mlx-community--Qwen3-0.6B-4bit and ...SmolLM-135M-Instruct-fp16> \
//   ORVLET_ENGINE_TEST_BINARY=<orvlet-engine> pnpm exec tsx --test tests/engine-request-loads-model.row2365.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const TOKEN = "ef".repeat(32);
const skip = !home ? "set ORVLET_ENGINE_TEST_MODEL_HOME" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

async function api(port: number, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}
const resident = async (port: number) => ((await api(port, "/api/ps")).json.models as { name: string }[]).map((entry) => entry.name).sort();
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("naming an unloaded model loads it for the request, lists it as loaded, and a ttl releases it", { skip, timeout: 300_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-load-on-request-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    engineOptions: { home: home!, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  t.after(() => engine.stop());
  const port = engine.port;
  const listing = (await engine.request("listModels")) as { id: string }[];
  const qwen = listing.find((model) => model.id.startsWith("mlx-community/Qwen3-0.6B-4bit"))?.id;
  const smol = listing.find((model) => model.id.startsWith("mlx-community/SmolLM-135M-Instruct-fp16"))?.id;
  assert.ok(qwen && smol, `installed models required: ${listing.map((model) => model.id).join(", ")}`);

  // Installed but nothing loaded yet.
  const before = (await api(port, "/v1/models")).json.data as { id: string; loaded?: boolean }[];
  assert.equal(before.find((model) => model.id === qwen)?.loaded ?? false, false);
  assert.deepEqual(await resident(port), []);

  // Naming the model loads it for the request and serves a real completion.
  const first = await api(port, "/v1/chat/completions", { model: qwen, max_tokens: 8, temperature: 0, messages: [{ role: "user", content: "Say hi." }] });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.ok(first.json.choices[0].message, "a real completion came back");
  assert.deepEqual(await resident(port), [qwen]);
  const after = (await api(port, "/v1/models")).json.data as { id: string; loaded?: boolean }[];
  assert.equal(after.find((model) => model.id === qwen)?.loaded, true);
  assert.equal(after.find((model) => model.id === smol)?.loaded ?? false, false, "the other installed model stays unloaded");

  // A second model named by a request is loaded on demand too, with a 2 s ttl that releases it.
  const second = await api(port, "/v1/chat/completions", { model: smol, ttl: 2, max_tokens: 8, temperature: 0, messages: [{ role: "user", content: "Say hi." }] });
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.deepEqual(await resident(port), [qwen, smol].sort());
  const deadline = Date.now() + 20_000;
  while ((await resident(port)).includes(smol) && Date.now() < deadline) await sleep(100);
  assert.deepEqual(await resident(port), [qwen], "the ttl released the model the API stopped using");

  // A name that is not installed is a clear 404, not a load.
  const unknown = await api(port, "/v1/chat/completions", { model: "mlx-community/not-installed", max_tokens: 1, messages: [{ role: "user", content: "hi" }] });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, "model_not_found");
});
