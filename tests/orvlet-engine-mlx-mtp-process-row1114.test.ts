// MLX native MTP (row 1114) through the REAL native engine process: presets as the settings owner
// passes them, the loopback HTTP API and the control channel. Opt-in: needs a built engine and a model
// home holding (symlinks to) the MTPLX `Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed` snapshot, whose
// root `mtp.safetensors` is the model's own MTP head. Nothing is downloaded. Skipped otherwise.
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home> [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] \
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/orvlet-engine-mlx-mtp-process-row1114.test.ts
// Measurements (no prompt or answer text) are printed as `[row1114-mlx]` JSON lines.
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

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const TOKEN = "ef".repeat(32);
const MTPLX = process.env.ORVLET_ROW1114_MODEL ?? "Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed";
const skip = !home ? "set ORVLET_ENGINE_TEST_MODEL_HOME" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

type Engine = Awaited<ReturnType<typeof startOrvletEngineProcess>>;

async function start(state: string, presets: OrvletEnginePreset[]): Promise<Engine> {
  return startOrvletEngineProcess({
    executablePath: binary, token: TOKEN,
    engineOptions: { home: home!, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0, presets },
    logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
  });
}

async function modelId(state: string): Promise<string> {
  const probe = await start(state, []);
  try {
    const listing = (await probe.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as { id: string }[];
    const id = listing.find((model) => model.id === MTPLX || model.id.startsWith(MTPLX + "/"))?.id;
    assert.ok(id, `the MTPLX snapshot is required: ${listing.map((model) => model.id).join(", ")}`);
    return id;
  } finally { await probe.stop(); }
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

/** The pinned MTP iterator's emitted-token identity (specs/orvlet-engine-mtp-speculation.md, "MLX
 *  verification counts"). Prefill yields one target token; each round yields its accepted candidates plus
 *  the target's correction or bonus; a round needs one candidate of output budget, so the last token of a
 *  `length` turn may come from one target-only step; an end-of-sequence token is pulled but discarded, and
 *  any lookahead after it in the same round is never pulled. */
function reconcileEmitted(verification: any, completionTokens: number, finish: string, depth: number) {
  const produced = 1 + verification.roundCount + verification.acceptedDraftTokenCount;
  assert.equal(verification.emittedTokenCount, completionTokens, "emitted counts equal the completion's tokens");
  // Each round proposes `depth` candidates unless the output budget is nearly spent, when it proposes
  // fewer; every round verifies its candidates plus one position.
  const shortfall = verification.roundCount * depth - verification.draftTokenCount;
  assert.ok(shortfall >= 0 && shortfall <= depth * (depth - 1), `${shortfall} candidates short of full rounds`);
  if (finish !== "length") assert.equal(shortfall, 0, "a turn that stops before its budget proposes full rounds");
  assert.equal(verification.targetVerifiedTokenCount, verification.draftTokenCount + verification.roundCount);
  if (finish === "length") {
    const targetOnly = verification.emittedTokenCount - produced;
    assert.ok(targetOnly >= 0 && targetOnly <= 1, `length turn: ${targetOnly} target-only steps (expected 0 or 1)`);
    return { produced, targetOnlySteps: targetOnly, notEmitted: 0 };
  }
  const notEmitted = produced - verification.emittedTokenCount;
  assert.ok(notEmitted >= 1 && notEmitted <= depth + 1,
    `stop turn: ${notEmitted} produced tokens not emitted (end-of-sequence plus at most ${depth} lookahead)`);
  return { produced, targetOnlySteps: 0, notEmitted };
}

async function status(engine: Engine) {
  return orvletEngineStatusSchema.parse(await engine.request("status", undefined, { timeoutMs: 10_000 }));
}

function log(value: unknown) { console.log("[row1114-mlx] " + JSON.stringify(value)); }

const prompts = ["Explain in five sentences how a refrigerator keeps food cold.",
  "Write a short Python function that returns the squares of a list of integers, with a docstring.",
  "List the planets of the solar system in order, with one sentence about each."];

const depths = [1, 2, 3] as const;

test("the MTPLX Qwen3.5 MLX head proposes 1-3 candidates the target verifies, exactly (rows 504, 1114)", { skip, timeout: 1_500_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-row1114-mlx-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const id = await modelId(state);
  const engine = await start(state, [
    { alias: "plain", model: id },
    ...depths.map((depth) => ({ alias: `mtp${depth}`, model: id, mtpDepth: depth })),
  ]);
  t.after(() => engine.stop());

  // Warm every load once.
  await chat(engine, "plain", "Say hello.", 8);
  for (const depth of depths) await chat(engine, `mtp${depth}`, "Say hello.", 8);

  // Greedy exactness and accepted/rejected counts on every preset. A preset's depth is where the
  // loaded head starts; it adapts within the supported depths 1-3 between requests from its verifier
  // counts (specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md), so the depth a request ran at
  // is read from its own rounds.
  // Modal references (row 504, specs/orvlet-engine-mtp-speculation.md, "Row 504 acceptance gate"):
  // single-token decoding of this model on this stack sporadically changes one request's output
  // (plain decoding included, greedy included, at a few percent of requests), so one capture is not
  // a reference. Each pair runs plain and MTP three times each, interleaved, and compares the modal
  // outputs. A pair is comparable when both arms have a majority output (at least two of three); the
  // modal outputs of every comparable pair must be identical. Too few comparable pairs (fewer than
  // 7 of 9 greedy or 14 of 18 seeded) makes the run inconclusive, which fails the gate.
  const repeats = 3, minimumComparableGreedy = 7, minimumComparableSampled = 14;
  const modal = (texts: string[]) => {
    const counts = new Map<string, number>();
    for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
    const [text, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!;
    return { text, count, outliers: texts.length - count, majority: count * 2 > texts.length };
  };
  let greedyComparable = 0, greedyOutliers = { plain: 0, mtp: 0 };
  for (const depth of depths) {
    for (const [index, prompt] of prompts.entries()) {
      const plainRuns: Awaited<ReturnType<typeof chat>>[] = [], fastRuns: Awaited<ReturnType<typeof chat>>[] = [];
      let verification: any, before: unknown, loaded: Awaited<ReturnType<typeof status>> | undefined;
      for (let run = 0; run < repeats; run += 1) {
        plainRuns.push(await chat(engine, "plain", prompt, 192));
        if (run === 0) before = (await status(engine)).model?.mtpDepth;
        fastRuns.push(await chat(engine, `mtp${depth}`, prompt, 192));
        if (run === 0) { loaded = await status(engine); verification = loaded.model?.speculativeVerification; }
      }
      const plain = modal(plainRuns.map((run) => run.text)), fast = modal(fastRuns.map((run) => run.text));
      const comparable = plain.majority && fast.majority;
      greedyOutliers = { plain: greedyOutliers.plain + plain.outliers, mtp: greedyOutliers.mtp + fast.outliers };
      const ran = Math.ceil(verification.draftTokenCount / verification.roundCount);
      log({ check: "greedy", preset: depth, ranAtDepth: ran, prompt: index, comparable, identical: plain.text === fast.text,
        plainOutliers: plain.outliers, mtpOutliers: fast.outliers, plainTokens: plainRuns[0]!.tokens,
        mtpTokens: fastRuns[0]!.tokens, mtpDepthAfter: loaded?.model?.mtpDepth, acceptance: verification.acceptedDraftTokenCount / verification.draftTokenCount,
        verification });
      assert.ok(depths.includes(loaded?.model?.mtpDepth as 1 | 2 | 3), "the loaded head reports a supported depth");
      assert.ok(before === undefined || before === null || depths.includes(before as 1 | 2 | 3));
      if (comparable) {
        greedyComparable += 1;
        assert.equal(fast.text, plain.text, `preset ${depth}, prompt ${index}: modal MTP output equals modal ordinary decoding`);
      }
      const first = fastRuns[0]!;
      const finish = first.json.choices[0].finish_reason as string;
      log({ check: "reconcile", preset: depth, prompt: index, finish, ...reconcileEmitted(verification, first.tokens, finish, ran) });
    }
  }
  log({ check: "greedy-summary", comparable: greedyComparable, pairs: 9, requestsPerArm: 9 * repeats, outliers: greedyOutliers });
  assert.ok(greedyComparable >= minimumComparableGreedy,
    `greedy: ${greedyComparable} of 9 pairs comparable, ${minimumComparableGreedy} required`);

  // Sampled requests: candidates are the head's greedy choices and the verifier emits the target's own
  // sample at every position, drawing the request's sampler once per emitted token. A seeded request
  // verifies sequentially, one single-token target forward per verified position, so it runs the same
  // forwards, cache operations and draws as ordinary decoding of the same seed and must equal it.
  let sampledComparable = 0, sampledOutliers = { plain: 0, mtp: 0 };
  for (const depth of depths) {
    let comparablePairs = 0, proposed = 0;
    const inconclusiveSeeds: number[] = [];
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const plainTexts: string[] = [], fastTexts: string[] = [];
      for (let run = 0; run < repeats; run += 1) {
        plainTexts.push((await chat(engine, "plain", prompts[0], 64, 0.8, seed)).text);
        fastTexts.push((await chat(engine, `mtp${depth}`, prompts[0], 64, 0.8, seed)).text);
        const verification = (await status(engine)).model?.speculativeVerification as any;
        assert.ok(verification && verification.roundCount > 0, `depth ${depth}, seed ${seed}: the request ran MTP rounds`);
        assert.equal(verification.targetModelCallCount, verification.acceptedDraftTokenCount + verification.roundCount,
          `depth ${depth}, seed ${seed}: a seeded round runs one target forward per verified position`);
        assert.equal(verification.targetVerifiedTokenCount, verification.targetModelCallCount);
        proposed += verification.draftTokenCount;
      }
      const plain = modal(plainTexts), fast = modal(fastTexts);
      const comparable = plain.majority && fast.majority;
      sampledOutliers = { plain: sampledOutliers.plain + plain.outliers, mtp: sampledOutliers.mtp + fast.outliers };
      log({ check: "sampled-seed", depth, seed, comparable, identical: plain.text === fast.text,
        plainOutliers: plain.outliers, mtpOutliers: fast.outliers });
      if (comparable) {
        comparablePairs += 1;
        assert.equal(fast.text, plain.text, `depth ${depth}, seed ${seed}: modal seeded MTP output matches modal ordinary decoding of the same seed`);
      } else inconclusiveSeeds.push(seed);
    }
    sampledComparable += comparablePairs;
    log({ check: "sampled", depth, seeds: 6, comparable: comparablePairs, inconclusiveSeeds, proposed });
    assert.ok(proposed > 0, `depth ${depth}: sampled requests run through the MTP verifier`);
  }
  log({ check: "sampled-summary", comparable: sampledComparable, pairs: 18, requestsPerArm: 18 * repeats, outliers: sampledOutliers });
  assert.ok(sampledComparable >= minimumComparableSampled,
    `sampled: ${sampledComparable} of 18 pairs comparable, ${minimumComparableSampled} required`);

  // Decode throughput: 256 greedy tokens, runs per mode alternating, median. Decode-only (first to last
  // streamed token); wall time including prefill is kept for comparison.
  // ORVLET_ROW1114_THROUGHPUT_RUNS=0 skips this streamed comparison (the fixed-depth sweep below remains).
  const runs = Number(process.env.ORVLET_ROW1114_THROUGHPUT_RUNS ?? 5);
  const aliases = ["plain", ...depths.map((depth) => `mtp${depth}`)];
  const decode: Record<string, number[]> = Object.fromEntries(aliases.map((alias) => [alias, []]));
  const server: Record<string, (number | null)[]> = Object.fromEntries(aliases.map((alias) => [alias, []]));
  const wall: Record<string, number[]> = Object.fromEntries(aliases.map((alias) => [alias, []]));
  const acceptance: Record<string, number[]> = Object.fromEntries(aliases.map((alias) => [alias, []]));
  for (let run = 0; run < runs; run += 1)
    for (const alias of aliases) {
      const result = await streamedDecode(engine, alias, prompts[2] + ` (${run})`, 256);
      decode[alias]!.push(result.decodeTokensPerSecond);
      server[alias]!.push(result.serverPredictedPerSecond);
      wall[alias]!.push(result.tokens / result.wallSeconds);
      if (alias !== "plain") {
        const verification = (await status(engine)).model?.speculativeVerification as any;
        acceptance[alias]!.push(verification.acceptedDraftTokenCount / verification.draftTokenCount);
      }
    }
  const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]!; };
  const medians = Object.fromEntries(aliases.map((alias) => [alias, median(decode[alias]!)]));
  log({ check: "throughput", runs, decodeTokensPerSecond: decode, serverPredictedPerSecond: server, wallTokensPerSecond: wall,
    acceptance, medianDecode: medians,
    decodeSpeedup: Object.fromEntries(depths.map((depth) => [`mtp${depth}`, medians[`mtp${depth}`]! / medians.plain!])),
    wallSpeedup: Object.fromEntries(depths.map((depth) => [`mtp${depth}`, median(wall[`mtp${depth}`]!) / median(wall.plain!)])) });
  if (runs > 0) for (const alias of aliases) assert.ok(medians[alias]! > 0);

  // Fixed depths: the Engine's tuner sweeps ordinary decoding and depths 1-3 with request-local depth
  // overrides (no adaptation), fresh caches, alternating trial order and an output check per sample.
  const tuneRuns = Number(process.env.ORVLET_ROW1114_TUNE_RUNS ?? 5);
  await chat(engine, "mtp1", "Say hello.", 8); // the tuner measures the loaded target
  const receipt = orvletEngineMtpTuneReceiptSchema.parse(await engine.request("tuneMTPDepth",
    { id: crypto.randomUUID(), model: "mtp1", promptTokens: 128, maxTokens: 256, runs: tuneRuns }, { timeoutMs: 1_200_000 }));
  const baseline = receipt.candidates.find((candidate) => candidate.depth === null)!.medianGenerationTokensPerSecond;
  log({ check: "fixedDepthSweep", runs: tuneRuns, bestDepth: receipt.bestDepth, device: receipt.device,
    candidates: receipt.candidates.map((candidate) => ({ depth: candidate.depth, median: candidate.medianGenerationTokensPerSecond,
      speedup: candidate.medianGenerationTokensPerSecond / baseline, correct: candidate.outputMatchesBaseline,
      tokensPerSecond: candidate.samples.map((sample) => sample.generationTokensPerSecond),
      accepted: candidate.samples.map((sample) => sample.verification?.acceptedDraftTokenCount ?? null),
      proposed: candidate.samples.map((sample) => sample.verification?.draftTokenCount ?? null) })) });
  assert.deepEqual(receipt.candidates.map((candidate) => candidate.depth), [null, 1, 2, 3]);
  for (const candidate of receipt.candidates) assert.notEqual(candidate.outputMatchesBaseline, false, `depth ${candidate.depth} output matches`);
});

// Row 504 sampled-exactness control: plain (non-MTP) seeded sampled decoding repeated verbatim.
// The sampled MTP gate above compares MTP output to ONE plain run per seed, so a mismatch alone
// cannot say whether the verifier or plain decoding itself moved. This control runs plain decoding
// three times per seed at the gate's prompt/temperature/budget and requires bit-identical text:
// if it holds while an MTP comparison fails, the divergence is MTP-specific; if it fails, plain
// sampled decoding is nondeterministic on this stack and no MTP fix can make the gate exact.
test("plain seeded sampled decoding repeats identically, the row 504 control", { skip, timeout: 900_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-row504-control-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const id = await modelId(state);
  const engine = await start(state, [{ alias: "plain", model: id }]);
  t.after(() => engine.stop());
  await chat(engine, "plain", "Say hello.", 8);
  const greedy = [await chat(engine, "plain", prompts[0], 64), await chat(engine, "plain", prompts[0], 64)];
  log({ check: "control-greedy", identical: greedy[0].text === greedy[1].text });
  assert.equal(greedy[0].text, greedy[1].text, "greedy plain decoding repeats identically");
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const repeats = [];
    for (let repeat = 0; repeat < 3; repeat += 1) repeats.push((await chat(engine, "plain", prompts[0], 64, 0.8, seed)).text);
    const identical = repeats.every((text) => text === repeats[0]);
    log({ check: "control-sampled", seed, repeats: repeats.length, identical, distinctOutputs: new Set(repeats).size });
    assert.ok(identical, `seed ${seed}: plain seeded sampled decoding is deterministic across repeats`);
  }
});

test("the emitted-token identity reconciles the counts recorded on the first MTPLX qualification run", () => {
  // From docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1114/mlx-process-test.log
  // (192 max tokens; prompts 0 and 1 ended on end of sequence, prompt 2 on the length limit).
  const recorded = [
    { finish: "stop", tokens: 152, v: { roundCount: 106, draftTokenCount: 106, acceptedDraftTokenCount: 47, targetVerifiedTokenCount: 212, emittedTokenCount: 152 } },
    { finish: "stop", tokens: 146, v: { roundCount: 78, draftTokenCount: 78, acceptedDraftTokenCount: 68, targetVerifiedTokenCount: 156, emittedTokenCount: 146 } },
    { finish: "length", tokens: 192, v: { roundCount: 117, draftTokenCount: 117, acceptedDraftTokenCount: 73, targetVerifiedTokenCount: 234, emittedTokenCount: 192 } },
  ];
  const naive = recorded.filter(({ v }) => v.emittedTokenCount === v.roundCount + v.acceptedDraftTokenCount).length;
  assert.equal(naive, 1, "rounds + accepted alone does not explain the emitted counts");
  assert.deepEqual(recorded.map(({ v, tokens, finish }) => reconcileEmitted(v, tokens, finish, 1)), [
    { produced: 154, targetOnlySteps: 0, notEmitted: 2 },
    { produced: 147, targetOnlySteps: 0, notEmitted: 1 },
    { produced: 191, targetOnlySteps: 1, notEmitted: 0 },
  ]);
});
