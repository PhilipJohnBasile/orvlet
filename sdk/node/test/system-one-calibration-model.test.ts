// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, open, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../../../packages/desktop/src/main/orvletEngineProcess.ts";
import {
  OrvletSystemOneClient,
  applyDecisionCalibration,
  choice,
  fitDecisionCalibration,
  systemOneCriteriaHash,
  systemOneTaskHash,
  verifyDecisionCalibration,
  type DecisionCalibrationBinding,
  type LabelledDecisionExample,
} from "../src/index.ts";

const question = choice(
  "Classify the HTTP response status code in the state. A code is a server error exactly when it is an integer from 500 through 599 inclusive. Select the corresponding category.",
  {
    server_error: "The status code is from 500 through 599 inclusive.",
    not_server_error: "The status code is outside the range 500 through 599.",
  },
);
const labels = Object.keys(question.criteria);
const calibrationCodes = [400, 500, 401, 501, 402, 502, 403, 503, 404, 504];
const evaluationCodes = [405, 505, 406, 506, 407, 507, 408, 508, 409, 509];
const threshold = 0.8;
const gold = (code: number) => code >= 500 && code <= 599 ? "server_error" : "not_server_error";
const identity = (s: Awaited<ReturnType<typeof stat>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

/** Hash actual Library weight bytes, not repository names or model response assertions. */
async function weightManifest(location: string) {
  const info = await stat(location);
  const root = info.isDirectory() ? location : resolve(location, "..");
  let names: string[];
  if (info.isDirectory()) {
    names = (await readdir(root)).filter((name) => name.endsWith(".safetensors")).sort();
  } else {
    const name = basename(location), split = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/u.exec(name);
    if (split) {
      const count = Number(split[3]);
      assert.equal(Number(split[2]), 1); assert.ok(count >= 1 && count <= 256);
      names = Array.from({ length: count }, (_, index) => `${split[1]}-${String(index + 1).padStart(5, "0")}-of-${split[3]}.gguf`);
    } else names = [name];
  }
  assert.ok(names.length > 0 && names.length <= 512, "a bounded real weight-file set is required");
  const weights: { path: string; bytes: number; sha256: string }[] = [];
  for (const name of names) {
    const path = join(root, name), before = await stat(path), handle = await open(path, "r");
    try {
      assert.equal(identity(await handle.stat()), identity(before));
      const hash = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      assert.equal(identity(await handle.stat()), identity(before));
      assert.equal(identity(await stat(path)), identity(before));
      weights.push({ path: name, bytes: before.size, sha256: hash.digest("hex") });
    } finally { await handle.close(); }
  }
  const manifest = { schema: "orvlet-test-weight-manifest-v1", weights };
  return { manifest, revision: createHash("sha256").update(JSON.stringify(manifest)).digest("hex") };
}

function reviewReceipt(rows: { probabilities: Record<string, number>; goldLabel: string }[]) {
  let accepted = 0, acceptedErrors = 0, reviewErrors = 0;
  for (const row of rows) {
    const predicted = labels.reduce((best, label) => row.probabilities[label]! > row.probabilities[best]! ? label : best);
    const error = Number(predicted !== row.goldLabel);
    if (row.probabilities[predicted]! >= threshold) { accepted++; acceptedErrors += error; }
    else reviewErrors += error;
  }
  return { threshold, count: rows.length, accepted, reviewed: rows.length - accepted,
    acceptedCoverage: accepted / rows.length, reviewCoverage: 1 - accepted / rows.length,
    acceptedErrors, reviewErrors, acceptedErrorRate: accepted ? acceptedErrors / accepted : null };
}
function independentScores(rows: { probabilities: Record<string, number>; goldLabel: string }[]) {
  return {
    brier: rows.reduce((sum, row) => sum + labels.reduce((total, label) => total + (row.probabilities[label]! - Number(label === row.goldLabel)) ** 2, 0), 0) / rows.length,
    logLoss: rows.reduce((sum, row) => sum - Math.log(Math.max(row.probabilities[row.goldLabel]!, 1e-15)), 0) / rows.length,
  };
}

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
test("real MLX and GGUF calibration pipeline uses owned disjoint labels and hashed weight revisions", {
  skip: home ? false : "set ORVLET_ENGINE_TEST_MODEL_HOME to the existing cached-model home",
  timeout: 180_000,
}, async (t) => {
  assert.equal(new Set([...calibrationCodes, ...evaluationCodes]).size, 20);
  for (const split of [calibrationCodes, evaluationCodes]) assert.equal(split.filter((code) => gold(code) === "server_error").length, 5);
  const state = await mkdtemp(join(tmpdir(), "orvlet-calibration-model-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const token = randomBytes(32).toString("hex");
  const engine = await startOrvletEngineProcess({
    executablePath: resolve("packages/desktop/native/orvlet-engine/.build/release/orvlet-engine"),
    token, engineOptions: { home: home!, stateDirectory: state, promptReuse: true, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} }, startTimeoutMs: 20_000,
  });
  t.after(() => engine.stop());
  const client = new OrvletSystemOneClient({ url: `http://127.0.0.1:${engine.port}`, token });
  const models = await engine.request("listModels") as { id: string; path: string }[];
  for (const prefix of ["mlx-community/Qwen3-0.6B-4bit", "bartowski/Llama-3.2-1B-Instruct-GGUF/"]) {
    const model = models.find((entry) => entry.id === prefix || entry.id.startsWith(prefix));
    assert.ok(model, `required cached model ${prefix}`);
    const before = await weightManifest(model.path);
    await engine.request("load", { model: model.id, contextTokens: 512 });
    const started = performance.now(), examples: LabelledDecisionExample[] = [];
    let computePrecision: DecisionCalibrationBinding["computePrecision"] | undefined;
    for (const code of [...calibrationCodes, ...evaluationCodes]) {
      const request = { model: model.id, state: `HTTP response status: ${code}.`, scoring: "batched_candidate_logits" as const, questions: { classification: question } };
      const response = await client.evaluate(request);
      assert.equal(response.orvlet?.calibration, "uncalibrated");
      assert.equal(response.orvlet?.method, "batched_candidate_logits");
      assert.equal(response.orvlet?.generations, 0); assert.equal(response.usage.output_tokens, 0);
      assert.equal(response.orvlet?.prompt_revision, "orvlet-systemone-labels-v1");
      if (computePrecision) assert.equal(response.orvlet?.compute_precision, computePrecision);
      computePrecision = response.orvlet!.compute_precision;
      examples.push({ request, response, questionId: "classification", goldLabel: gold(code) });
    }
    assert.ok(computePrecision);
    const binding: DecisionCalibrationBinding = {
      model: model.id, modelRevision: before.revision, taskRevision: systemOneTaskHash(question),
      questionType: "choice", labels, criteriaRevision: systemOneCriteriaHash(question),
      promptRevision: "orvlet-systemone-labels-v1", computePrecision,
    };
    const calibration = examples.slice(0, 10), evaluation = examples.slice(10);
    const artifact = fitDecisionCalibration({ binding, calibration, evaluation, source: {
      authority: "owned", reference: "test://orvlet/http-status-server-error-v1; independently authored integer states; gold = 500 <= code <= 599", reviewer: "Deterministic exact-range rule; no model-generated labels or human risk review",
    } });
    verifyDecisionCalibration(artifact);
    verifyDecisionCalibration(JSON.parse(JSON.stringify(artifact)));
    assert.equal(artifact.splits.calibration.count, 10); assert.equal(artifact.splits.evaluation.count, 10);
    assert.notEqual(artifact.splits.calibration.sha256, artifact.splits.evaluation.sha256);
    const raw: { probabilities: Record<string, number>; goldLabel: string }[] = [], fitted: typeof raw = [];
    for (const example of evaluation) {
      const original = JSON.stringify(example.response);
      const answer = (example.response as { answers: { classification: { probabilities: Record<string, number> } } }).answers.classification;
      const applied = applyDecisionCalibration({ artifact, binding, request: example.request, questionId: example.questionId, response: example.response, minimumProbability: threshold });
      assert.equal(applied.disposition, applied.winningProbability >= threshold ? "accepted" : "review");
      assert.equal(JSON.stringify(example.response), original, "post-processing must not relabel native distributions");
      raw.push({ probabilities: answer.probabilities, goldLabel: example.goldLabel });
      fitted.push({ probabilities: applied.probabilities, goldLabel: example.goldLabel });
    }
    for (const [rows, expected] of [[raw, artifact.heldOut.raw], [fitted, artifact.heldOut.calibrated]] as const) {
      const computed = independentScores(rows);
      assert.ok(Math.abs(computed.brier - expected.brier) < 1e-10);
      assert.ok(Math.abs(computed.logLoss - expected.logLoss) < 1e-10);
      assert.equal(expected.reliability.reduce((sum, bin) => sum + bin.count, 0), 10);
    }
    const after = await weightManifest(model.path);
    assert.deepEqual(after, before, "cached model weight bytes must remain unchanged");
    t.diagnostic(JSON.stringify({ model: model.id, modelRevision: before.revision, weights: before.manifest.weights,
      binding, calibrationCodes, evaluationCodes, artifactSha256: artifact.sha256, temperature: artifact.temperature,
      raw: artifact.heldOut.raw, fitted: artifact.heldOut.calibrated,
      review: { raw: reviewReceipt(raw), fitted: reviewReceipt(fitted) }, elapsedMs: performance.now() - started,
      limitation: "20 owned toy examples per model qualify only the fitter/application pipeline. No representative accuracy, calibration quality, task-risk guarantee, or production artifact binding is established. Native distributions remain uncalibrated." }));
  }
});
