// Run with: pnpm exec tsx --test packages/shared/test/continued-pretraining.row2801.test.ts
// Continued pretraining schema (row 2801, specs/train-continued-pretraining-row2801.md).
import assert from "node:assert/strict";
import test from "node:test";
import { continuedPretrainingReportSchema, continuedPretrainingSchema } from "../src/train-and-export/continuedPretrainingRow2801.js";
import { presetHyperparameters, trainingHyperparametersSchema } from "../src/train-and-export/hyperparameters.js";
import { trainingWorkerEventSchema } from "../src/train-and-export/jobs.js";

const base = () => ({ ...presetHyperparameters("quick"), pretrain: { replayShare: 0.2, replayFile: "/data/replay.txt" } });

test("a job without pretrain parses as before and gets no pretrain key", () => {
  const parsed = trainingHyperparametersSchema.parse(presetHyperparameters("quick"));
  assert.equal(parsed.pretrain, undefined);
});

test("defaults and bounds", () => {
  assert.deepEqual(continuedPretrainingSchema.parse({ replayFile: "r.txt" }), { replayShare: 0.2, replayFile: "r.txt", heldOutShare: 0.1 });
  assert.equal(continuedPretrainingSchema.parse({ replayShare: 0 }).replayShare, 0);
  assert.equal(continuedPretrainingSchema.safeParse({ replayShare: 0.51, replayFile: "r" }).success, false);
  assert.equal(continuedPretrainingSchema.safeParse({ replayShare: -0.1, replayFile: "r" }).success, false);
  assert.equal(continuedPretrainingSchema.safeParse({ replayShare: 0.2 }).success, false);
  assert.equal(continuedPretrainingSchema.safeParse({ replayShare: 0, heldOutShare: 0.01 }).success, false);
  assert.equal(continuedPretrainingSchema.safeParse({ replayShare: 0, extra: 1 }).success, false);
});

test("pretrain is admitted for SFT LoRA/DoRA only, without packing or DT-LoRA", () => {
  assert.equal(trainingHyperparametersSchema.safeParse(base()).success, true);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...base(), fineTuneType: "dora" }).success, true);
  for (const bad of [{ method: "dpo" }, { fineTuneType: "full" }, { sequencePacking: true }, { dtLora: { stableRank: 2 } }]) {
    const result = trainingHyperparametersSchema.safeParse({ ...base(), ...bad });
    assert.equal(result.success, false, JSON.stringify(bad));
  }
});

test("completed event carries the held-out report", () => {
  const report = {
    blockLength: 128, domainTrainBlocks: 8, replayTrainBlocks: 2, requestedReplayShare: 0.2, actualReplayShare: 0.2,
    domainHeldOutBlocks: 1, replayHeldOutBlocks: 1, domainLossBefore: 3, domainLossAfter: 2, replayLossBefore: 2.5, replayLossAfter: 2.6,
    domainLossChange: -1, replayLossChange: 0.1,
  };
  assert.equal(continuedPretrainingReportSchema.safeParse(report).success, true);
  const event = trainingWorkerEventSchema.parse({ event: "completed", pretrain: report, summary: "ok" });
  assert.equal(event.event === "completed" && event.pretrain?.domainLossChange, -1);
  assert.equal(continuedPretrainingReportSchema.safeParse({ ...report, domainLossAfter: Number.NaN }).success, false);
});
