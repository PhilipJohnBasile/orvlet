// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
  fitDecisionCalibration,
  applyDecisionCalibration,
  verifyDecisionCalibration,
  systemOneCriteriaHash,
  systemOneTaskHash,
  choice,
  noul,
  score,
  OrvletSystemOneError,
  type DecisionCalibrationBinding,
  type LabelledDecisionExample,
} from "../src/index.ts";
const question = choice("Classify the example.", { yes: "supported", no: "unsupported" });
const binding: DecisionCalibrationBinding = {
  model: "fixture",
  modelRevision: "a".repeat(64),
  taskRevision: systemOneTaskHash(question),
  questionType: "choice",
  labels: ["yes", "no"],
  criteriaRevision: systemOneCriteriaHash(question),
  promptRevision: "orvlet-systemone-labels-v1",
  computePrecision: "gguf_native",
};
function example(id: number, p = 0.99, goldLabel = id % 2 ? "no" : "yes"): LabelledDecisionExample {
  const confidence =
    1 +
    (p === 0 ? 0 : p * Math.log(p)) / Math.log(2) +
    (p === 1 ? 0 : (1 - p) * Math.log(1 - p)) / Math.log(2);
  return {
    questionId: "decision",
    goldLabel,
    request: {
      model: "fixture",
      state: `Example ${id}`,
      questions: { decision: question },
      scoring: "batched_candidate_logits",
    },
    response: {
      model: "fixture",
      answers: {
        decision: {
          type: "choice",
          choice: p >= 0.5 ? "yes" : "no",
          probabilities: { yes: p, no: 1 - p },
          confidence,
        },
      },
      usage: { input_tokens: 10, output_tokens: 0 },
      orvlet: {
        method: "batched_candidate_logits",
        calibration: "uncalibrated",
        generations: 0,
        prompt_revision: "orvlet-systemone-labels-v1",
        temperature: 1,
        compute_precision: "gguf_native",
        compute: {
          shared_prefill_tokens: 1,
          question_tokens: 9,
          padding_tokens: 0,
          forward_calls: 2,
          batch_rows: 1,
          candidate_logits: 2,
        },
      },
    },
  };
}
const input = () => ({
  binding: structuredClone(binding),
  source: {
    authority: "owned" as const,
    reference: "Independently authored numeric fixture probabilities",
    reviewer: "Orvlet fixture author",
  },
  calibration: Array.from({ length: 10 }, (_, i) => example(i)),
  evaluation: Array.from({ length: 10 }, (_, i) => example(i + 10)),
});
const rejects = (f: () => unknown) =>
  assert.throws(f, (e) => e instanceof OrvletSystemOneError && e.code === "invalid_calibration");
test("fit binds separate labelled splits and reports known raw and fitted held-out metrics", () => {
  const artifact = fitDecisionCalibration(input());
  verifyDecisionCalibration(artifact);
  assert.equal(artifact.heldOut.raw.accuracy, 0.5);
  assert.ok(Math.abs(artifact.heldOut.raw.brier - 0.9802) < 1e-10);
  assert.ok(Math.abs(artifact.heldOut.raw.expectedCalibrationError - 0.49) < 1e-10);
  assert.ok(artifact.heldOut.calibrated.logLoss < artifact.heldOut.raw.logLoss);
  assert.ok(artifact.heldOut.calibrated.brier < artifact.heldOut.raw.brier);
  assert.equal(artifact.heldOut.raw.reliability[9]!.count, 10);
  assert.equal(artifact.heldOut.raw.reliability[0]!.meanProbability, null);
  assert.notEqual(artifact.splits.calibration.sha256, artifact.splits.evaluation.sha256);
  assert.deepEqual(fitDecisionCalibration(input()), artifact);
  assert.doesNotThrow(() => verifyDecisionCalibration(JSON.parse(JSON.stringify(artifact))));
});
test("evaluation labels never select the fitted parameter", () => {
  const a = input(),
    b = input();
  b.evaluation.forEach((e) => {
    e.goldLabel = "yes";
  });
  const first = fitDecisionCalibration(a),
    second = fitDecisionCalibration(b);
  assert.equal(first.temperature, second.temperature);
  assert.equal(first.splits.calibration.sha256, second.splits.calibration.sha256);
  assert.notEqual(first.splits.evaluation.sha256, second.splits.evaluation.sha256);
});
test("normalized duplicates refuse within and across splits even with changed labels", () => {
  for (const sameSplit of [true, false]) {
    const a = input();
    if (sameSplit) a.calibration[1] = example(0, 0.99, "no");
    else a.evaluation[0] = example(0, 0.99, "no");
    rejects(() => fitDecisionCalibration(a));
  }
  const a = input();
  a.evaluation[0]!.request.state = "  Example\n0  ";
  rejects(() => fitDecisionCalibration(a));
});
test("source, bounds, ordered criteria and scoring contracts are explicit", () => {
  const empty = input();
  empty.calibration.pop();
  rejects(() => fitDecisionCalibration(empty));
  const unlicensed = input();
  unlicensed.source.authority = "licensed" as "owned";
  rejects(() => fitDecisionCalibration(unlicensed));
  const order = input();
  order.calibration[0]!.request.questions.decision = choice("Classify the example.", {
    no: "unsupported",
    yes: "supported",
  });
  rejects(() => fitDecisionCalibration(order));
  const descriptions = input();
  descriptions.calibration[0]!.request.questions.decision = choice("Classify the example.", {
    yes: "different meaning",
    no: "unsupported",
  });
  rejects(() => fitDecisionCalibration(descriptions));
  const gold = input();
  gold.evaluation[0]!.goldLabel = "invented";
  rejects(() => fitDecisionCalibration(gold));
  const model = input();
  model.calibration[0]!.request.model = "another";
  assert.throws(() => fitDecisionCalibration(model));
});
test("artifact integrity, binding and explicit review thresholds refuse stale reuse", () => {
  const artifact = fitDecisionCalibration(input()),
    e = example(100);
  const call = {
    artifact,
    binding,
    request: e.request,
    questionId: e.questionId,
    response: e.response,
    minimumProbability: 0.9,
  };
  const review = applyDecisionCalibration(call);
  assert.equal(review.disposition, "review");
  assert.equal(review.calibration, "temperature_scaling");
  assert.equal(
    applyDecisionCalibration({ ...call, minimumProbability: 0 }).disposition,
    "accepted",
  );
  assert.equal(
    (e.response as { orvlet: { calibration: string } }).orvlet.calibration,
    "uncalibrated",
  );
  const tampered = structuredClone(artifact);
  tampered.temperature = 2;
  rejects(() => verifyDecisionCalibration(tampered));
  rejects(() =>
    applyDecisionCalibration({ ...call, binding: { ...binding, modelRevision: "c".repeat(64) } }),
  );
  rejects(() => applyDecisionCalibration({ ...call, minimumProbability: NaN }));
  rejects(() => applyDecisionCalibration({ ...call, minimumProbability: 1.01 }));
});
test("caller mutations cannot change the artifact's binding or provenance", () => {
  const a = input(),
    artifact = fitDecisionCalibration(a);
  a.binding.labels[0] = "changed";
  a.source.reference = "changed";
  assert.deepEqual(artifact.binding.labels, ["yes", "no"]);
  assert.notEqual(artifact.source.reference, "changed");
  verifyDecisionCalibration(artifact);
});
test("zero probability arithmetic remains finite without inventing outcomes", () => {
  const a = input();
  a.calibration = a.calibration.map((_, i) => example(i, 1));
  a.evaluation = a.evaluation.map((_, i) => example(i + 10, 1));
  const artifact = fitDecisionCalibration(a);
  verifyDecisionCalibration(artifact);
  assert.ok(Number.isFinite(artifact.heldOut.raw.logLoss));
});
test("yes/no and ordered scores use their own labels and return calibrated values", () => {
  for (const q of [noul("Supported?"), score("Support", ["unsupported", "supported"])]) {
    const a = input();
    a.binding.questionType = q.type;
    a.binding.taskRevision = systemOneTaskHash(q);
    a.binding.labels = q.type === "noul" ? ["false", "true"] : ["0", "1"];
    a.binding.criteriaRevision = systemOneCriteriaHash(q);
    for (const e of [...a.calibration, ...a.evaluation]) {
      e.request.questions.decision = q;
      e.goldLabel = a.binding.labels[Number(e.goldLabel === "no")]!;
      const r = e.response as { answers: Record<string, unknown> };
      r.answers.decision =
        q.type === "noul"
          ? { type: "noul", noul: 0.01 }
          : {
              type: "score",
              score: 0.01,
              legend: { "0": "unsupported", "1": "supported" },
              probabilities: { "0": 0.99, "1": 0.01 },
              confidence: 1 + (0.99 * Math.log(0.99) + 0.01 * Math.log(0.01)) / Math.log(2),
            };
    }
    const artifact = fitDecisionCalibration(a),
      e = a.evaluation[0]!;
    const applied = applyDecisionCalibration({
      artifact,
      binding: a.binding,
      request: e.request,
      questionId: e.questionId,
      response: e.response,
      minimumProbability: 0.9,
    });
    assert.equal(applied.disposition, "review");
    assert.ok(q.type === "noul" ? applied.noul !== undefined : applied.score !== undefined);
  }
});

test("wire-equivalent JSON inputs cannot evade split leakage checks", () => {
  const a = input();
  a.calibration[0]!.request.state = { date: new Date("2026-01-01T00:00:00.000Z") };
  a.evaluation[0]!.request.state = { date: "2026-01-01T00:00:00.000Z" };
  rejects(() => fitDecisionCalibration(a));
  const b = input();
  b.calibration[0]!.request.state = { id: 0, ignored: undefined };
  b.evaluation[0]!.request.state = { id: 0 };
  rejects(() => fitDecisionCalibration(b));
  const c = input();
  c.source = { ...c.source, license: undefined } as typeof c.source;
  verifyDecisionCalibration(fitDecisionCalibration(c));
});
test("changed question instructions refuse fit and artifact reuse", () => {
  const a = input();
  a.calibration[0]!.request.questions.decision = choice("Opposite meaning.", {
    yes: "supported",
    no: "unsupported",
  });
  rejects(() => fitDecisionCalibration(a));
  const artifact = fitDecisionCalibration(input()),
    e = example(200);
  e.request.questions.decision = choice("Opposite meaning.", {
    yes: "supported",
    no: "unsupported",
  });
  rejects(() =>
    applyDecisionCalibration({
      artifact,
      binding,
      request: e.request,
      questionId: e.questionId,
      response: e.response,
      minimumProbability: 0.8,
    }),
  );
});
test("reliability boundary means survive verification and JSON roundtrip", () => {
  for (const p of [0.6, 0.8]) {
    const a = input();
    a.calibration = a.calibration.map((_, i) => example(i, p));
    a.evaluation = a.evaluation.map((_, i) => example(i + 10, p));
    const artifact = fitDecisionCalibration(a);
    verifyDecisionCalibration(artifact);
    verifyDecisionCalibration(JSON.parse(JSON.stringify(artifact)));
  }
});
test("admitted floating-point distribution tolerance does not invalidate its metrics", () => {
  const q = choice("Classify the example.", {
      yes: "supported",
      no: "unsupported",
      other: "other",
    }),
    a = input();
  a.binding.labels = ["yes", "no", "other"];
  a.binding.criteriaRevision = systemOneCriteriaHash(q);
  for (const e of [...a.calibration, ...a.evaluation]) {
    e.request.questions.decision = q;
    e.goldLabel = "no";
    const ps = [1, 0, 9e-7],
      entropy = -ps.reduce((n, p) => n + (p === 0 ? 0 : p * Math.log(p)), 0),
      r = e.response as {
        answers: Record<string, unknown>;
        orvlet: { compute: { candidate_logits: number } };
      };
    r.answers.decision = {
      type: "choice",
      choice: "yes",
      probabilities: { yes: 1, no: 0, other: 9e-7 },
      confidence: Math.max(0, Math.min(1, 1 - entropy / Math.log(3))),
    };
    r.orvlet.compute.candidate_logits = 3;
  }
  const artifact = fitDecisionCalibration(a);
  verifyDecisionCalibration(artifact);
  verifyDecisionCalibration(JSON.parse(JSON.stringify(artifact)));
});

test("artifact and response nesting remain bounded without a stack overflow", () => {
  const a = input();
  let nested: unknown = "leaf";
  for (let i = 0; i < 66; i++) nested = [nested];
  (a.evaluation[0]!.response as Record<string, unknown>).untrusted = nested;
  rejects(() => fitDecisionCalibration(a));
  const artifact = fitDecisionCalibration(input());
  (artifact as unknown as Record<string, unknown>).untrusted = nested;
  rejects(() => verifyDecisionCalibration(artifact));
});
