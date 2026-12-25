// GGUF self-speculation (row 1224), GGUF native MTP (row 1114) and per-Mac MTP depth tuning (row 505)
// through the REAL native engine process: Main's process starter, presets as the settings owner passes
// them, the loopback HTTP API and the control channel. Opt-in: needs a built engine and a model home
// (symlinks to models already on disk; nothing is downloaded) with the Llama 3.2 1B Instruct GGUF and
// the Qwen3.5 4B MTP GGUF. Skipped otherwise.
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home> [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] \
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/orvlet-engine-gguf-speculation-process-row1224.test.ts
// Measurements (no prompt or answer text) are printed as `[row1224-process]` JSON lines.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { orvletEngineMtpTuneReceiptSchema, type OrvletEnginePreset } from "../packages/shared/src/orvlet-engine-runtime.ts";
import { orvletEngineStatusSchema } from "../packages/shared/src/orvlet-engine.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const TOKEN = "cd".repeat(32);
const LLAMA = "bartowski/Llama-3.2-1B-Instruct-GGUF/";
const QWEN35 = "unsloth/Qwen3.5-4B-MTP-GGUF/";
const skip = !home ? "set ORVLET_ENGINE_TEST_MODEL_HOME" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

type Engine = Awaited<ReturnType<typeof startOrvletEngineProcess>>;

async function start(state: string, presets: OrvletEnginePreset[]): Promise<Engine> {
  return startOrvletEngineProcess({
    executablePath: binary, token: TOKEN,
    engineOptions: { home: home!, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0, presets },
    logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
  });
}

async function ids(state: string): Promise<{ llama: string; qwen35: string }> {
  const probe = await start(state, []);
  try {
    const listing = (await probe.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as { id: string }[];
    const llama = listing.find((model) => model.id.startsWith(LLAMA))?.id;
    const qwen35 = listing.find((model) => model.id.startsWith(QWEN35))?.id;
    assert.ok(llama && qwen35, `cached GGUF models required: ${listing.map((model) => model.id).join(", ")}`);
    return { llama, qwen35 };
  } finally { await probe.stop(); }
}

async function chat(engine: Engine, model: string, content: string, maxTokens = 96): Promise<any> {
  const started = performance.now();
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, temperature: 0, messages: [{ role: "user", content }] }),
  });
  const json = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(json));
  const timings = json.timings ?? {};
  console.log("[row1224-process] " + JSON.stringify({ model, wallMs: Math.round(performance.now() - started),
    completionTokens: json.usage?.completion_tokens, predictedPerSecond: timings.predicted_per_second,
    speculative: json.usage?.speculative_decoding ?? null, draftN: timings.draft_n ?? null,
    draftAccepted: timings.draft_n_accepted ?? null }));
  return json;
}

async function status(engine: Engine) {
  return orvletEngineStatusSchema.parse(await engine.request("status", undefined, { timeoutMs: 10_000 }));
}

const repeatPrompt = (nonce: string) => `Copy the following list exactly, one item per line, then stop.\n${
  Array.from({ length: 40 }, (_, index) => `${index + 1}. ${nonce} item ${["river", "mountain", "library", "market", "clock"][index % 5]} ${index * 7}`).join("\n")}`;

test("self-speculation presets answer exactly like ordinary decoding and report real proposal counts", { skip, timeout: 600_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-row1224-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const { llama } = await ids(state);
  const engine = await start(state, [
    { alias: "plain-llama", model: llama },
    { alias: "ngram-llama", model: llama, selfSpeculation: "ngram-simple" },
    { alias: "mod-llama", model: llama, selfSpeculation: "ngram-mod" },
  ]);
  t.after(() => engine.stop());
  for (const nonce of ["alpha", "beta"]) {
    const prompt = repeatPrompt(nonce);
    const plain = await chat(engine, "plain-llama", prompt, 160);
    assert.equal(plain.usage.speculative_decoding, undefined, "ordinary decoding reports no speculation");
    for (const alias of ["ngram-llama", "mod-llama"]) {
      const fast = await chat(engine, alias, prompt, 160);
      assert.equal(fast.choices[0].message.content, plain.choices[0].message.content, `${alias} answers like ordinary decoding`);
      assert.equal(fast.usage.completion_tokens, plain.usage.completion_tokens);
      const speculation = fast.usage.speculative_decoding;
      assert.equal(speculation.method, alias === "ngram-llama" ? "ngram-simple" : "ngram-mod");
      assert.ok(speculation.accepted_tokens <= speculation.proposed_tokens);
      assert.equal(speculation.rejected_tokens, speculation.proposed_tokens - speculation.accepted_tokens);
      assert.equal(fast.timings.draft_n, speculation.proposed_tokens);
      if (alias === "ngram-llama") assert.ok(speculation.accepted_tokens > 0, "a copied list is proposed from the prompt and accepted");
      const loaded = await status(engine);
      assert.equal(loaded.model?.selfSpeculation, speculation.method);
      assert.ok(loaded.model?.speculativeVerification, "the status carries the latest verification counts");
      assert.equal(loaded.model?.speculativeVerification?.draftTokenCount, speculation.proposed_tokens);
    }
  }
  // Unsupported model fallback: an MTP depth on a GGUF without MTP layers loads with ordinary decoding.
  await engine.request("load", { model: llama, mtpDepth: 1 }, { timeoutMs: 120_000 });
  const fellBack = await status(engine);
  assert.equal(fellBack.model?.mtpDepth ?? null, null);
  assert.equal(fellBack.model?.mtpRequestedDepth, 1);
  assert.match(fellBack.model?.mtpUnavailable ?? "", /no MTP/u);
  const answer = await chat(engine, llama, "Say hello in one short sentence.", 24);
  assert.equal(answer.usage.speculative_decoding, undefined, "nothing claims that MTP ran");
});

test("the Qwen3.5 GGUF's own MTP head proposes candidates the target verifies, at each depth", { skip, timeout: 900_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-row1114-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const { qwen35 } = await ids(state);
  const engine = await start(state, [
    { alias: "plain-qwen35", model: qwen35 },
    { alias: "mtp1-qwen35", model: qwen35, mtpDepth: 1 },
    { alias: "mtp2-qwen35", model: qwen35, mtpDepth: 2 },
    { alias: "mtp3-qwen35", model: qwen35, mtpDepth: 3 },
  ]);
  t.after(() => engine.stop());
  const prompts = ["Explain in five sentences how a refrigerator keeps food cold.",
    "Write a short Python function that returns the squares of a list of integers, with a docstring."];
  for (const prompt of prompts) {
    const plain = await chat(engine, "plain-qwen35", prompt, 128);
    for (const depth of [1, 2, 3]) {
      const fast = await chat(engine, `mtp${depth}-qwen35`, prompt, 128);
      const speculation = fast.usage.speculative_decoding;
      assert.equal(speculation.method, "draft-mtp");
      assert.ok(speculation.rounds > 0 && speculation.proposed_tokens > 0);
      assert.ok(speculation.proposed_tokens <= speculation.rounds * depth);
      assert.equal(speculation.mtp_head_calls, speculation.rounds);
      assert.ok(speculation.target_calls < fast.usage.completion_tokens, "accepted candidates save target forward passes");
      console.log("[row1224-process] " + JSON.stringify({ parity: `qwen35 depth ${depth}`,
        identicalToPlain: fast.choices[0].message.content === plain.choices[0].message.content }));
      // Row 1114: depths 1–2 are the exact depths. Depth 3 is an explicit opt-in whose 4-row verification
      // batch may round differently (specs/orvlet-engine-mtp-speculation.md, "Exact depths").
      if (depth < 3) {
        assert.equal(fast.usage.completion_tokens, plain.usage.completion_tokens);
        assert.equal(fast.choices[0].message.content, plain.choices[0].message.content, `depth ${depth} equals ordinary decoding`);
      }
      const loaded = await status(engine);
      assert.equal(loaded.model?.mtpDepth, depth);
      assert.ok((loaded.model?.mtpAcceptance ?? -1) >= 0);
    }
  }
});

test("the MTP depth sweep measures, checks correctness, and its binding survives restart only on this Mac and model", { skip, timeout: 1_800_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-row505-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const { qwen35, llama } = await ids(state);
  let engine = await start(state, [{ alias: "tuned-qwen35", model: qwen35, mtpDepth: 1 }]);
  await chat(engine, "tuned-qwen35", "Say hello.", 8);
  const raw = await engine.request("tuneMTPDepth", { id: crypto.randomUUID(), model: "tuned-qwen35", promptTokens: 128, maxTokens: 64, runs: 2 },
    { timeoutMs: 1_200_000 });
  const receipt = orvletEngineMtpTuneReceiptSchema.parse(raw);
  console.log("[row505-receipt] " + JSON.stringify({ bestDepth: receipt.bestDepth, device: receipt.device, format: receipt.format,
    candidates: receipt.candidates.map((candidate) => ({ depth: candidate.depth, median: candidate.medianGenerationTokensPerSecond,
      correct: candidate.outputMatchesBaseline, durationsMs: candidate.samples.map((sample) => Math.round(sample.durationMs)),
      accepted: candidate.samples.map((sample) => sample.verification?.acceptedDraftTokenCount ?? null),
      proposed: candidate.samples.map((sample) => sample.verification?.draftTokenCount ?? null) })) }));
  console.log("[row1115-conditions] " + JSON.stringify({ conditions: receipt.conditions, trialOrder: receipt.trialOrder }));
  // Row 1114: by default the GGUF sweep measures only the exact depths (verification batches below the
  // 4-row K-quant kernel switch); depth 3 needs the explicit opt-in below.
  assert.deepEqual(receipt.candidates.map((candidate) => candidate.depth), [null, 1, 2]);
  assert.equal(receipt.settings.includeInexactDepths, undefined);
  assert.equal(receipt.format, "gguf");
  // Row 1115: every sample carries the power policy and macOS conditions; the order is reproducible.
  assert.ok(receipt.conditions, "the sweep records its thermal and power conditions");
  assert.ok(receipt.candidates.every((candidate) => candidate.samples.every((sample) => sample.conditions)));
  assert.deepEqual(receipt.trialOrder, [[0, 1, 2], [1, 2, 0]]);
  assert.ok(receipt.device && receipt.modelIdentity);
  assert.ok(receipt.candidates.every((candidate) => candidate.outputMatchesBaseline !== undefined), "every candidate's output was compared");
  for (const candidate of receipt.candidates.slice(1))
    for (const sample of candidate.samples) assert.ok((sample.verification?.draftTokenCount ?? 0) > 0);
  const optIn = orvletEngineMtpTuneReceiptSchema.parse(await engine.request("tuneMTPDepth",
    { id: crypto.randomUUID(), model: "tuned-qwen35", promptTokens: 128, maxTokens: 64, runs: 2, includeInexactDepths: true },
    { timeoutMs: 1_200_000 }));
  console.log("[row1114-inexact-receipt] " + JSON.stringify({ bestDepth: optIn.bestDepth,
    candidates: optIn.candidates.map((candidate) => ({ depth: candidate.depth, median: candidate.medianGenerationTokensPerSecond,
      correct: candidate.outputMatchesBaseline })) }));
  assert.deepEqual(optIn.candidates.map((candidate) => candidate.depth), [null, 1, 2, 3]);
  assert.equal(optIn.settings.includeInexactDepths, true);
  // A depth whose output differed from ordinary decoding never wins.
  const winner = optIn.candidates.find((candidate) => candidate.depth === optIn.bestDepth);
  if (winner) assert.notEqual(winner.outputMatchesBaseline, false);
  await engine.stop();

  // Apply's result: depth + binding in the preset. A restart with this preset uses the depth.
  const depth = receipt.bestDepth ?? 1;
  const binding = { device: receipt.device!, modelIdentity: receipt.modelIdentity!, depth, measuredAt: receipt.createdAt };
  engine = await start(state, [{ alias: "tuned-qwen35", model: qwen35, mtpDepth: depth, mtpTuning: binding }]);
  await chat(engine, "tuned-qwen35", "Say hello.", 8);
  let loaded = await status(engine);
  assert.equal(loaded.model?.mtpDepth, depth, "restart keeps the tuned depth on the Mac and files it was measured on");
  assert.equal(loaded.model?.mtpTuningStale ?? null, null);
  await engine.stop();

  // Another Mac: the binding no longer matches; ordinary decoding, and the status says why.
  engine = await start(state, [{ alias: "tuned-qwen35", model: qwen35, mtpDepth: depth,
    mtpTuning: { ...binding, device: "Apple M1 / 8589934592" } }]);
  const other = await chat(engine, "tuned-qwen35", "Say hello.", 8);
  assert.equal(other.usage.speculative_decoding, undefined);
  loaded = await status(engine);
  assert.equal(loaded.model?.mtpDepth ?? null, null);
  assert.equal(loaded.model?.mtpTuningStale, "device");
  assert.equal(loaded.model?.mtpRequestedDepth, depth);
  await engine.stop();

  // Changed model files (another content identity): the same.
  engine = await start(state, [{ alias: "tuned-qwen35", model: qwen35, mtpDepth: depth,
    mtpTuning: { ...binding, modelIdentity: "0".repeat(64) } }]);
  await chat(engine, "tuned-qwen35", "Say hello.", 8);
  loaded = await status(engine);
  assert.equal(loaded.model?.mtpTuningStale, "model");
  assert.equal(loaded.model?.mtpDepth ?? null, null);

  // An unsupported model cannot be tuned and nothing changes.
  await engine.request("load", { model: llama }, { timeoutMs: 120_000 });
  await assert.rejects(engine.request("tuneMTPDepth", { id: crypto.randomUUID(), model: llama }, { timeoutMs: 60_000 }),
    /MTP/u);
  await engine.stop();
});
