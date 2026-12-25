// Row 2807 (specs/model-studio-preflight-row2807.md): the recommendation rule and request validation. The arms themselves
// run in the worker (native/train-worker/tests/run_preflight_real_row2807.py).
import assert from "node:assert/strict";
import test from "node:test";
import { adviseFromArms, preflightRequestSchema, presetHyperparameters } from "../packages/shared/src/train-and-export/index.ts";

const arm = (id: "base" | "canon" | "verify-repair", score: number) => ({ id, correct: Math.round(score * 20), total: 20, score, seconds: 1, generatedTokensApprox: 5, repairs: 0, stillRejected: 0, samples: [] });
const plan = { predictedTotalSeconds: 600, predictedPeakBytes: 4 * 1024 ** 3 };

test("a non-training arm that reaches the target says do not train, with the training cost beside it", () => {
  const verdict = adviseFromArms([arm("base", 0.6), arm("canon", 0.9), arm("verify-repair", 0.95)], 0.9, plan);
  assert.equal(verdict.advice, "enough-without-training");
  assert.equal(verdict.bestArm, "verify-repair");
  assert.match(verdict.sentence, /Training is not needed.*95%.*base 60%.*10\.0 min.*4\.0 GiB/u);
});

test("prompting that helps but misses the target says refine; flat prompting says training is likelier", () => {
  assert.equal(adviseFromArms([arm("base", 0.2), arm("canon", 0.5)], 0.9).advice, "refine-elicitation");
  const flat = adviseFromArms([arm("base", 0.2), arm("canon", 0.25)], 0.9, plan);
  assert.equal(flat.advice, "training-likely-needed");
  assert.match(flat.sentence, /fine-tuning is the likelier way up/u);
});

test("the request defaults the target and few-shot count and bounds the verifier", () => {
  const parsed = preflightRequestSchema.parse({ op: "preflight", model: "m", evaluationSetPath: "/x.jsonl", hyperparameters: presetHyperparameters("quick") });
  assert.equal(parsed.target, 0.9);
  assert.equal(parsed.fewShotCount, 3);
  assert.equal(parsed.canon, "");
  assert.equal(preflightRequestSchema.safeParse({ ...parsed, evaluationSetPath: "rel.jsonl" }).success, false);
});
