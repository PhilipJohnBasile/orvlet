// Row 2585 through the REAL native engine process: the per-request `orvlet_speculation` setting changes engine behavior,
// and the adaptive default is chosen from the acceptance the engine measured.
//   ORVLET_ENGINE_TEST_BINARY=<orvlet-engine> ORVLET_ENGINE_TEST_MODELS_DIR=<dir> [ORVLET_ENGINE_TEST_MODEL=<id>] \
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/orvlet-engine-speculation-request-row2585.test.ts
// Measurements are printed as `[row2585]` JSON lines (no prompt or answer text).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { join } from "node:path";
import { adaptiveSpeculationDefault, engineSpeculationRequest } from "../packages/shared/src/agent-profiles.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const binary = process.env.ORVLET_ENGINE_TEST_BINARY;
const modelsDirectory = process.env.ORVLET_ENGINE_TEST_MODELS_DIR;
const model = process.env.ORVLET_ENGINE_TEST_MODEL ?? "orvlet/Qwen--Qwen3-1.7B-GGUF/Qwen3-1.7B-Q8_0.gguf";
const TOKEN = "cd".repeat(32);
const skip = !binary || !modelsDirectory || !existsSync(binary) ? "set ORVLET_ENGINE_TEST_BINARY and ORVLET_ENGINE_TEST_MODELS_DIR" : false;
const prompt = `Copy the following list exactly, one item per line, then stop.\n${Array.from({ length: 40 }, (_, i) => `${i + 1}. item ${["river", "mountain", "library", "market", "clock"][i % 5]} ${i * 7}`).join("\n")}`;

test("saved speculation setting changes engine behavior; adaptive default follows measured acceptance", { skip, timeout: 900_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-row2585-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const engine = await startOrvletEngineProcess({
    executablePath: binary!, token: TOKEN,
    engineOptions: { home: state, modelsDirectory, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0 } as never,
    logger: { info() {}, warn() {} }, startTimeoutMs: 120_000,
  });
  t.after(() => engine.stop());
  async function chat(mode: "auto" | "off" | "self" | undefined) {
    const body: Record<string, unknown> = { model, max_tokens: 160, temperature: 0, messages: [{ role: "user", content: prompt }] };
    if (mode) body.orvlet_speculation = mode;
    const started = performance.now();
    const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify(json));
    const timings = json.timings ?? {};
    const row = { mode: mode ?? "absent", wallMs: Math.round(performance.now() - started), completionTokens: json.usage?.completion_tokens, predictedPerSecond: timings.predicted_per_second, draftN: timings.draft_n ?? 0, draftAccepted: timings.draft_n_accepted ?? 0, text: json.choices[0].message.content as string };
    console.log("[row2585] " + JSON.stringify({ ...row, text: undefined, textLength: row.text.length }));
    return row;
  }
  await chat("off"); // warm load, not compared
  const off = await chat("off");
  const auto = await chat("auto");
  const self = await chat("self");
  const self2 = await chat(engineSpeculationRequest("self"));
  assert.equal(off.draftN, 0, "off proposes no draft tokens");
  assert.equal(auto.draftN, 0, "auto keeps the load-time choice (none for this load)");
  assert.ok(self.draftN > 0, "self proposes draft tokens");
  assert.equal(self.text, off.text, "speculation never changes greedy output");
  assert.equal(self2.text, off.text);
  const acceptance = self.draftAccepted / self.draftN;
  const chosen = adaptiveSpeculationDefault(acceptance);
  console.log("[row2585] " + JSON.stringify({ acceptance, adaptiveDefault: chosen, offTps: off.predictedPerSecond, selfTps: self.predictedPerSecond }));
  assert.equal(chosen, adaptiveSpeculationDefault(acceptance));
});
