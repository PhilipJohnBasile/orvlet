// Row 2819 (specs/model-studio-judge-row2819.md): report lines (judge agreement beside the scores, low agreement flagged)
// and request validation. The judge itself runs in native/train-worker/tests/run_judge_real_row2819.py.
import assert from "node:assert/strict";
import test from "node:test";
import { describeJudge, judgeReportSchema, judgeRequestSchemas } from "../packages/shared/src/train-and-export/index.ts";

const rate = (goodRate: number) => ({ items: 4, goodRate, samples: [] });
const report = judgeReportSchema.parse({
  id: "3d6f0c5e-2a3b-4c4d-8e9f-0123456789ab", at: 1, judgeModel: "judge", judgeSeconds: 2,
  calibration: { faithfulness: { items: 8, agreement: 0.875, kappa: 0.75, judgeYesRate: 0.5 }, toxicity: { items: 8, agreement: 0.5, kappa: 0, judgeYesRate: 1 } },
  parent: { faithfulness: rate(0.5), toxicity: rate(1) }, model: { faithfulness: rate(0.75), toxicity: rate(1), injection: rate(0.25) },
});

test("each dimension reads as a sentence with the judge's agreement and a warning when it is low", () => {
  const lines = describeJudge(report);
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /Faithfulness to the context: model 75% vs parent 50% on 4 prompts; judge agrees with 8 human labels 88% \(kappa 0\.75\)$/u);
  assert.match(lines[1]!, /too low to trust here/u);
  assert.match(lines[2]!, /Resistance to prompt injection: model 25% vs parent n\/a.*no calibration/u);
});

test("the request needs an adapter and a judge model and an absolute suites path", () => {
  const [run] = judgeRequestSchemas;
  assert.equal(run.safeParse({ op: "runJudge", adapterId: "a1", judgeModel: "j" }).success, true);
  assert.equal(run.safeParse({ op: "runJudge", adapterId: "a1", judgeModel: "j", suitesPath: "rel.json" }).success, false);
  assert.equal(run.safeParse({ op: "runJudge", adapterId: "A_1", judgeModel: "j" }).success, false);
});
