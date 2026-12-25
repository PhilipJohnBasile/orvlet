// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Dynamic draft trees for EAGLE-3 heads (specs/orvlet-engine-dynamic-draft-trees.md) through the REAL
// native engine process: plain vs chain (row 603) vs tree, at concurrency 1 and 2, the Calibrate action,
// the greedy identity gate (modal of three runs per arm, row 504 style) and seeded requests staying on
// the chain. Opt-in: needs a built engine and a models folder holding (symlinks to)
//   mlx-community--Qwen3-8B-4bit                 target, Apache-2.0
//   RedHatAI--Qwen3-8B-speculator.eagle3         head, Apache-2.0
// Nothing is downloaded. Skipped otherwise.
//   ORVLET_ENGINE_TEST_MODELS_DIR=<folder> pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test \
//     tests/orvlet-engine-draft-trees-process.test.ts
// Measurements (no prompt or answer text) are printed as `[draft-tree]` JSON lines.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletEnginePreset } from "../packages/shared/src/orvlet-engine-runtime.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const modelsDir = process.env.ORVLET_ENGINE_TEST_MODELS_DIR;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const TOKEN = "ef".repeat(32);
const TARGET = process.env.ORVLET_DRAFT_TREE_TARGET_ID ?? "orvlet/mlx-community--Qwen3-8B-4bit";
const HEAD = process.env.ORVLET_DRAFT_TREE_HEAD_ID ?? "orvlet/RedHatAI--Qwen3-8B-speculator.eagle3";
const RUNS = Number(process.env.ORVLET_DRAFT_TREE_RUNS ?? 5);
const skip = !modelsDir ? "set ORVLET_ENGINE_TEST_MODELS_DIR" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

type Engine = Awaited<ReturnType<typeof startOrvletEngineProcess>>;
const engineLines: string[] = [];

async function start(home: string, presets: OrvletEnginePreset[]): Promise<Engine> {
  return startOrvletEngineProcess({
    executablePath: binary, token: TOKEN,
    engineOptions: { home, modelsDirectory: modelsDir!, stateDirectory: join(home, "state"), promptReuse: false, idleUnloadSeconds: 0, presets },
    logger: { info(line: string) { engineLines.push(line); }, warn(line: string) { engineLines.push(line); } }, startTimeoutMs: 60_000,
  });
}

function log(value: unknown) { console.log("[draft-tree] " + JSON.stringify(value)); }

async function chat(engine: Engine, model: string, content: string, maxTokens: number, temperature = 0, seed?: number) {
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, temperature, ...(seed === undefined ? {} : { seed }),
      messages: [{ role: "user", content }] }),
  });
  const json = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(json));
  return { text: String(json.choices[0].message.content ?? ""), tokens: Number(json.usage?.completion_tokens ?? 0) };
}

/** One streamed greedy request: decode rate over the tokens after the first content delta. */
async function streamed(engine: Engine, model: string, content: string, maxTokens: number) {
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
      if (chunk.usage?.completion_tokens !== undefined) tokens = chunk.usage.completion_tokens;
    }
  }
  assert.ok(first !== undefined && last !== undefined && last > first && tokens > 1);
  return { tokens, started, ended: performance.now(), decodeTokensPerSecond: (tokens - 1) / ((last - first) / 1000) };
}

const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]!; };
const prompts = ["Explain in five sentences how a refrigerator keeps food cold. /no_think",
  "Write a short Python function that returns the squares of a list of integers, with a docstring. /no_think",
  "List the planets of the solar system in order, with one sentence about each. /no_think",
  "Describe how to make a cup of tea, step by step. /no_think",
  "Explain what a hash table is and why lookups are fast on average. /no_think",
  "Write a SQL query that finds the ten most recent orders per customer, and explain it. /no_think"];

/** Concurrency 1 and 2 throughput for each alias, interleaved per run. */
async function measure(engine: Engine, aliases: string[], phase: string) {
  const single: Record<string, number[]> = Object.fromEntries(aliases.map((alias) => [alias, []]));
  const pairAggregate: Record<string, number[]> = Object.fromEntries(aliases.map((alias) => [alias, []]));
  const pairPerStream: Record<string, number[]> = Object.fromEntries(aliases.map((alias) => [alias, []]));
  for (const alias of aliases) await chat(engine, alias, "Say hello. /no_think", 8);
  for (let run = 0; run < RUNS; run += 1) {
    for (const alias of aliases) {
      await chat(engine, alias, "Say hello. /no_think", 4); // settle the alias (head load) outside the timing
      const prompt = prompts[2]!.replace(" /no_think", ` (${phase} ${run}) /no_think`);
      single[alias]!.push((await streamed(engine, alias, prompt, 256)).decodeTokensPerSecond);
      const pair = await Promise.all([0, 1].map((slot) =>
        streamed(engine, alias, prompts[slot]!.replace(" /no_think", ` (${phase} ${run}.${slot}) /no_think`), 256)));
      const wall = (Math.max(...pair.map((item) => item.ended)) - Math.min(...pair.map((item) => item.started))) / 1000;
      pairAggregate[alias]!.push(pair.reduce((sum, item) => sum + item.tokens, 0) / wall);
      pairPerStream[alias]!.push(...pair.map((item) => item.decodeTokensPerSecond));
    }
  }
  const summary = Object.fromEntries(aliases.map((alias) => [alias, {
    concurrency1MedianDecode: median(single[alias]!), concurrency2MedianAggregateWall: median(pairAggregate[alias]!),
    concurrency2MedianPerStreamDecode: median(pairPerStream[alias]!),
  }]));
  log({ check: "throughput", phase, target: TARGET, runs: RUNS, single, pairAggregate, pairPerStream, summary });
  return summary;
}

/** The modal output of `runs` tries, or null when no output repeats. */
function modal(texts: string[]): string | null {
  const counts = new Map<string, number>();
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
  const [text, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!;
  return count >= 2 ? text : null;
}

test("dynamic draft trees: plain vs chain vs tree at concurrency 1 and 2, calibration and the identity gate", { skip, timeout: 7_200_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-draft-trees-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const engine = await start(home, [
    { alias: "plain", model: TARGET },
    { alias: "eagle", model: TARGET, mtpDepth: 3, mtpAssistant: HEAD },
  ]);
  t.after(() => engine.stop());

  const chain = await measure(engine, ["plain", "eagle"], "chain");

  await chat(engine, "eagle", "Say hello. /no_think", 4);
  const before = engineLines.length;
  const receipt = await engine.request("calibrateDraftTree", { model: "eagle" }, { timeoutMs: 1_200_000 }) as any;
  log({ check: "calibration", seconds: receipt.seconds, chip: receipt.table.chip, contexts: receipt.table.contexts,
    verifyWidths: receipt.table.verifyWidths, verifyMilliseconds: receipt.table.verifyMilliseconds,
    draftWidths: receipt.table.draftWidths, draftMilliseconds: receipt.table.draftMilliseconds,
    saved: Boolean(receipt.savedPath) });
  assert.ok(receipt.savedPath, "the table was saved in the state directory");
  const saved = await readdir(join(home, "state", "draft-tree-costs"));
  assert.equal(saved.length, 1);
  assert.equal(engineLines.length >= before, true);

  // Greedy identity: modal of three tries per arm, interleaved.
  let comparable = 0, identical = 0;
  const outliers = { plain: 0, tree: 0 };
  for (const [index, prompt] of prompts.entries()) {
    const plainTexts: string[] = [], treeTexts: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      plainTexts.push((await chat(engine, "plain", prompt, 192)).text);
      const mark = engineLines.length;
      treeTexts.push((await chat(engine, "eagle", prompt, 192)).text);
      assert.ok(engineLines.slice(mark).some((line) => line.includes("native MTP draft tree accepted")),
        "a greedy unseeded request on the calibrated pair used the tree");
    }
    const plainModal = modal(plainTexts), treeModal = modal(treeTexts);
    outliers.plain += plainTexts.filter((text) => text !== plainModal).length;
    outliers.tree += treeTexts.filter((text) => text !== treeModal).length;
    if (plainModal !== null && treeModal !== null) {
      comparable += 1;
      if (plainModal === treeModal) identical += 1;
    }
    log({ check: "greedy", prompt: index, plainRepeats: plainModal !== null, treeRepeats: treeModal !== null,
      identical: plainModal !== null && plainModal === treeModal });
  }
  log({ check: "greedySummary", prompts: prompts.length, comparable, identical, outliers });

  // Seeded requests keep the chain's seeded-sequential verification and reproduce plain decoding.
  let seededComparable = 0, seededIdentical = 0;
  for (const seed of [1, 2, 3, 4]) {
    const plainTexts: string[] = [], eagleTexts: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      plainTexts.push((await chat(engine, "plain", prompts[0]!, 64, 0.8, seed)).text);
      const mark = engineLines.length;
      eagleTexts.push((await chat(engine, "eagle", prompts[0]!, 64, 0.8, seed)).text);
      const lines = engineLines.slice(mark);
      assert.ok(lines.some((line) => line.includes("native MTP accepted")) && !lines.some((line) => line.includes("draft tree")),
        "a seeded request stayed on the chain");
    }
    const plainModal = modal(plainTexts), eagleModal = modal(eagleTexts);
    if (plainModal !== null && eagleModal !== null) {
      seededComparable += 1;
      if (plainModal === eagleModal) seededIdentical += 1;
    }
  }
  log({ check: "seededSummary", seeds: 4, comparable: seededComparable, identical: seededIdentical });

  const tree = await measure(engine, ["plain", "eagle"], "tree");
  log({ check: "comparison", chainPhase: chain, treePhase: tree,
    treeOverPlainConcurrency1: tree.eagle!.concurrency1MedianDecode / tree.plain!.concurrency1MedianDecode,
    chainOverPlainConcurrency1: chain.eagle!.concurrency1MedianDecode / chain.plain!.concurrency1MedianDecode,
    treeOverPlainConcurrency2: tree.eagle!.concurrency2MedianAggregateWall / tree.plain!.concurrency2MedianAggregateWall,
    chainOverPlainConcurrency2: chain.eagle!.concurrency2MedianAggregateWall / chain.plain!.concurrency2MedianAggregateWall });

  assert.ok(comparable >= 5, "enough greedy pairs repeat to compare");
  assert.equal(identical, comparable, "every comparable greedy pair: tree modal output equals plain modal output");
  assert.ok(seededComparable >= 3, "enough seeded pairs repeat to compare");
  assert.equal(seededIdentical, seededComparable, "seeded chain output equals plain decoding");
});
