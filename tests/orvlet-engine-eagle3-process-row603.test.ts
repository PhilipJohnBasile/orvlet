// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// EAGLE-3 draft-head speculation (row 603) through the REAL native engine process: presets as the
// settings owner passes them, the loopback HTTP API and the control channel. Opt-in: needs a built
// engine and a models folder holding (symlinks to)
//   mlx-community--Qwen3-8B-4bit (and optionally mlx-community--Qwen3-8B-bf16)  target, Apache-2.0
//   RedHatAI--Qwen3-8B-speculator.eagle3                                      head, Apache-2.0
// Nothing is downloaded. Skipped otherwise.
//   ORVLET_ENGINE_TEST_MODELS_DIR=<folder> [ORVLET_ROW603_TARGET=orvlet/<folder>] \
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/orvlet-engine-eagle3-process-row603.test.ts
// Measurements (no prompt or answer text) are printed as `[row603]` JSON lines.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletEnginePreset } from "../packages/shared/src/orvlet-engine-runtime.ts";
import { orvletEngineMtpTuneReceiptSchema } from "../packages/shared/src/orvlet-engine-runtime.ts";
import { orvletEngineStatusSchema } from "../packages/shared/src/orvlet-engine.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const modelsDir = process.env.ORVLET_ENGINE_TEST_MODELS_DIR;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const TOKEN = "cd".repeat(32);
const TARGET = process.env.ORVLET_ROW603_TARGET ?? "orvlet/mlx-community--Qwen3-8B-4bit";
const HEAD = process.env.ORVLET_ROW603_HEAD ?? "orvlet/RedHatAI--Qwen3-8B-speculator.eagle3";
const skip = !modelsDir ? "set ORVLET_ENGINE_TEST_MODELS_DIR" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

type Engine = Awaited<ReturnType<typeof startOrvletEngineProcess>>;

async function start(home: string, presets: OrvletEnginePreset[]): Promise<Engine> {
  return startOrvletEngineProcess({
    executablePath: binary, token: TOKEN,
    engineOptions: { home, modelsDirectory: modelsDir!, stateDirectory: join(home, "state"), promptReuse: false, idleUnloadSeconds: 0, presets },
    logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
  });
}

async function chat(engine: Engine, model: string, content: string, maxTokens: number, temperature = 0, seed?: number):
  Promise<{ text: string; tokens: number; seconds: number; json: any }> {
  const started = performance.now();
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, temperature, ...(seed === undefined ? {} : { seed }),
      messages: [{ role: "user", content }] }),
  });
  const json = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(json));
  return { text: json.choices[0].message.content ?? "", tokens: json.usage?.completion_tokens ?? 0,
    seconds: (performance.now() - started) / 1000, json };
}

/** One streamed greedy request. Decode rate counts only the tokens after the first one, over the time
 *  from the first to the last streamed content delta, so prefill and time to first token are excluded.
 *  The server's own `timings.predicted_per_second` is kept alongside. */
async function streamedDecode(engine: Engine, model: string, content: string, maxTokens: number):
  Promise<{ tokens: number; decodeSeconds: number; decodeTokensPerSecond: number; serverPredictedPerSecond: number | null;
    wallSeconds: number }> {
  const started = performance.now();
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, temperature: 0, stream: true,
      stream_options: { include_usage: true }, messages: [{ role: "user", content }] }),
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "", first: number | undefined, last: number | undefined, tokens = 0;
  let predicted: number | null = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const now = performance.now();
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const chunk = JSON.parse(line.slice(6));
      if (chunk.choices?.[0]?.delta?.content) { first ??= now; last = now; }
      if (chunk.timings?.predicted_per_second !== undefined) predicted = chunk.timings.predicted_per_second;
      if (chunk.usage?.completion_tokens !== undefined) tokens = chunk.usage.completion_tokens;
    }
  }
  assert.ok(first !== undefined && last !== undefined && last > first, "the stream delivered more than one content delta");
  assert.ok(tokens > 1, "the stream reported its completion tokens");
  const decodeSeconds = (last - first) / 1000;
  return { tokens, decodeSeconds, decodeTokensPerSecond: (tokens - 1) / decodeSeconds, serverPredictedPerSecond: predicted,
    wallSeconds: (performance.now() - started) / 1000 };
}

async function status(engine: Engine) {
  return orvletEngineStatusSchema.parse(await engine.request("status", undefined, { timeoutMs: 10_000 }));
}

function log(value: unknown) { console.log("[row603] " + JSON.stringify(value)); }

const prompts = ["Explain in five sentences how a refrigerator keeps food cold. /no_think",
  "Write a short Python function that returns the squares of a list of integers, with a docstring. /no_think",
  "List the planets of the solar system in order, with one sentence about each. /no_think"];
const depths = [1, 2, 3] as const;

test("an EAGLE-3 head drafts 1-3 candidates for a Qwen3 target, which verifies them exactly (row 603)", { skip, timeout: 1_500_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row603-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const engine = await start(home, [
    { alias: "plain", model: TARGET },
    ...depths.map((depth) => ({ alias: `eagle${depth}`, model: TARGET, mtpDepth: depth, mtpAssistant: HEAD })),
  ]);
  t.after(() => engine.stop());

  await chat(engine, "plain", "Say hello. /no_think", 8);
  for (const depth of depths) await chat(engine, `eagle${depth}`, "Say hello. /no_think", 8);
  const loaded = await status(engine);
  log({ check: "loaded", model: loaded.model?.id, mtpDepth: loaded.model?.mtpDepth, mtpAssistant: loaded.model?.mtpAssistant });
  assert.equal(loaded.model?.mtpAssistant, HEAD);

  for (const depth of depths) {
    for (const [index, prompt] of prompts.entries()) {
      const plain = await chat(engine, "plain", prompt, 192);
      const fast = await chat(engine, `eagle${depth}`, prompt, 192);
      const verification = (await status(engine)).model?.speculativeVerification as any;
      log({ check: "greedy", depth, prompt: index, identical: fast.text === plain.text, plainTokens: plain.tokens,
        eagleTokens: fast.tokens, acceptance: verification ? verification.acceptedDraftTokenCount / verification.draftTokenCount : null,
        verification });
      assert.ok(verification && verification.draftTokenCount > 0, "the head proposed candidates");
      assert.equal(fast.text, plain.text, `depth ${depth}, prompt ${index}: EAGLE-3 output equals ordinary decoding`);
    }
  }

  for (const depth of depths) {
    let identical = 0;
    for (const seed of [1, 2, 3, 4]) {
      const plain = await chat(engine, "plain", prompts[0], 64, 0.8, seed);
      const fast = await chat(engine, `eagle${depth}`, prompts[0], 64, 0.8, seed);
      if (plain.text === fast.text) identical += 1;
    }
    log({ check: "sampled", depth, seeds: 4, identical });
    assert.equal(identical, 4, `depth ${depth}: a seeded sampled request matches ordinary decoding`);
  }

  const runs = Number(process.env.ORVLET_ROW603_THROUGHPUT_RUNS ?? 5);
  const aliases = ["plain", ...depths.map((depth) => `eagle${depth}`)];
  const decode: Record<string, number[]> = Object.fromEntries(aliases.map((alias) => [alias, []]));
  const wall: Record<string, number[]> = Object.fromEntries(aliases.map((alias) => [alias, []]));
  const acceptance: Record<string, number[]> = Object.fromEntries(aliases.map((alias) => [alias, []]));
  for (let run = 0; run < runs; run += 1)
    for (const alias of aliases) {
      const result = await streamedDecode(engine, alias, prompts[2].replace(" /no_think", ` (${run}) /no_think`), 256);
      decode[alias]!.push(result.decodeTokensPerSecond);
      wall[alias]!.push(result.tokens / result.wallSeconds);
      if (alias !== "plain") {
        const verification = (await status(engine)).model?.speculativeVerification as any;
        acceptance[alias]!.push(verification.acceptedDraftTokenCount / verification.draftTokenCount);
      }
    }
  const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]!; };
  const medians = Object.fromEntries(aliases.map((alias) => [alias, median(decode[alias]!)]));
  log({ check: "throughput", target: TARGET, runs, decodeTokensPerSecond: decode, wallTokensPerSecond: wall, acceptance,
    medianDecode: medians,
    decodeSpeedup: Object.fromEntries(depths.map((depth) => [`eagle${depth}`, medians[`eagle${depth}`]! / medians.plain!])) });
  for (const alias of aliases) assert.ok(medians[alias]! > 0);

  // Fixed depths through the Engine's tuner (request-local depth, no adaptation, output checked).
  const tuneRuns = Number(process.env.ORVLET_ROW603_TUNE_RUNS ?? 5);
  await chat(engine, "eagle1", "Say hello.", 8); // the tuner measures the loaded target
  const receipt = orvletEngineMtpTuneReceiptSchema.parse(await engine.request("tuneMTPDepth",
    { id: crypto.randomUUID(), model: "eagle1", promptTokens: 128, maxTokens: 256, runs: tuneRuns }, { timeoutMs: 1_200_000 }));
  const baseline = receipt.candidates.find((candidate) => candidate.depth === null)!.medianGenerationTokensPerSecond;
  log({ check: "fixedDepthSweep", target: TARGET, runs: tuneRuns, bestDepth: receipt.bestDepth,
    candidates: receipt.candidates.map((candidate) => ({ depth: candidate.depth, median: candidate.medianGenerationTokensPerSecond,
      speedup: candidate.medianGenerationTokensPerSecond / baseline, correct: candidate.outputMatchesBaseline,
      tokensPerSecond: candidate.samples.map((sample) => sample.generationTokensPerSecond),
      accepted: candidate.samples.map((sample) => sample.verification?.acceptedDraftTokenCount ?? null),
      proposed: candidate.samples.map((sample) => sample.verification?.draftTokenCount ?? null) })) });
  for (const candidate of receipt.candidates) assert.notEqual(candidate.outputMatchesBaseline, false, `depth ${candidate.depth} output matches`);
});
