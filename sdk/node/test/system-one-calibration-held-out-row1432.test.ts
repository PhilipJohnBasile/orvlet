// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
// Row 1432: decision calibration over the shipped held-out fixture label set
// (fixtures/decision-calibration-held-out-v1.json). Reports per-revision held-out
// calibration error and review-routing rates at three caller-selected thresholds.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  applyDecisionCalibration,
  choice,
  fitDecisionCalibration,
  systemOneCriteriaHash,
  systemOneTaskHash,
  verifyDecisionCalibration,
  type DecisionCalibrationBinding,
  type LabelledDecisionExample,
} from "../src/index.ts";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/decision-calibration-held-out-v1.json", import.meta.url), "utf8"),
) as {
  format: string;
  version: number;
  source: { authority: "owned"; reference: string; reviewer: string };
  examples: { id: string; split: "calibration" | "evaluation"; state: string; pYes: number; goldLabel: string }[];
};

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

function toExample(row: (typeof fixture.examples)[number]): LabelledDecisionExample {
  const p = row.pYes;
  const confidence =
    1 + (p * Math.log(p)) / Math.log(2) + ((1 - p) * Math.log(1 - p)) / Math.log(2);
  return {
    questionId: "decision",
    goldLabel: row.goldLabel,
    request: {
      model: "fixture",
      state: row.state,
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
  } as LabelledDecisionExample;
}

test("row1432 shipped held-out fixture: per-revision calibration error and review-routing rates at >=2 thresholds", () => {
  assert.equal(fixture.format, "orvlet.decision-calibration-fixture");
  assert.equal(fixture.version, 1);
  const calibration = fixture.examples.filter((e) => e.split === "calibration").map(toExample);
  const evaluation = fixture.examples.filter((e) => e.split === "evaluation").map(toExample);
  assert.ok(calibration.length >= 10 && evaluation.length >= 10, "both splits shipped");
  assert.equal(new Set(fixture.examples.map((e) => e.id)).size, fixture.examples.length);

  const artifact = fitDecisionCalibration({
    binding: structuredClone(binding),
    source: fixture.source,
    calibration,
    evaluation,
  });
  verifyDecisionCalibration(artifact);

  // Per-revision report: the artifact binds model/task/criteria/prompt revisions and
  // split hashes to the held-out (evaluation) calibration metrics.
  const report = {
    fixtureVersion: fixture.version,
    revisions: {
      modelRevision: artifact.binding.modelRevision,
      taskRevision: artifact.binding.taskRevision,
      criteriaRevision: artifact.binding.criteriaRevision,
      promptRevision: artifact.binding.promptRevision,
      calibrationSplitSha256: artifact.splits.calibration.sha256,
      evaluationSplitSha256: artifact.splits.evaluation.sha256,
    },
    heldOut: {
      count: evaluation.length,
      rawECE: artifact.heldOut.raw.expectedCalibrationError,
      calibratedECE: artifact.heldOut.calibrated.expectedCalibrationError,
      rawBrier: artifact.heldOut.raw.brier,
      calibratedBrier: artifact.heldOut.calibrated.brier,
      rawLogLoss: artifact.heldOut.raw.logLoss,
      calibratedLogLoss: artifact.heldOut.calibrated.logLoss,
      temperature: artifact.temperature,
    },
    routing: [] as { threshold: number; review: number; accepted: number; reviewRate: number }[],
  };
  assert.notEqual(report.revisions.calibrationSplitSha256, report.revisions.evaluationSplitSha256);
  assert.ok(Number.isFinite(report.heldOut.rawECE) && Number.isFinite(report.heldOut.calibratedECE));
  // The fixture is deliberately overconfident, so fitted calibration must not worsen held-out loss.
  assert.ok(report.heldOut.calibratedLogLoss <= report.heldOut.rawLogLoss + 1e-9, JSON.stringify(report.heldOut));

  for (const threshold of [0.6, 0.8, 0.95]) {
    let review = 0;
    for (const example of evaluation) {
      const applied = applyDecisionCalibration({
        artifact,
        binding,
        request: example.request,
        questionId: example.questionId,
        response: example.response,
        minimumProbability: threshold,
      });
      if (applied.disposition === "review") review += 1;
      else assert.equal(applied.disposition, "accepted");
    }
    report.routing.push({
      threshold,
      review,
      accepted: evaluation.length - review,
      reviewRate: review / evaluation.length,
    });
  }
  assert.ok(report.routing.length >= 2);
  for (let i = 1; i < report.routing.length; i += 1) {
    assert.ok(
      report.routing[i]!.reviewRate >= report.routing[i - 1]!.reviewRate,
      `review rate must be non-decreasing in threshold: ${JSON.stringify(report.routing)}`,
    );
  }
  assert.equal(report.routing[0]!.review + report.routing[0]!.accepted, evaluation.length);
  // Emit the report so the run log carries the rates (also asserted above).
  console.log(`row1432-report ${JSON.stringify(report)}`);
});
