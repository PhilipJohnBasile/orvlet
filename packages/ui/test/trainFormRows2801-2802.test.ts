import assert from "node:assert/strict";
import test from "node:test";
import { jobTrainingModeLine, parseHyperparameters, presetForm } from "../src/settings/model-library/trainShared.js";

test("QAT bits and group size in the form become the qat settings; blank means off", () => {
  const off = parseHyperparameters(presetForm("quick"));
  assert.ok("value" in off && off.value.qat === undefined);
  const on = parseHyperparameters({ ...presetForm("quick"), qatBits: "4", qatGroupSize: "64" });
  assert.ok("value" in on);
  assert.deepEqual(on.value.qat, { bits: 4, groupSize: 64 });
  const dora = parseHyperparameters({ ...presetForm("quick"), qatBits: "4", qatGroupSize: "64", fineTuneType: "dora" });
  assert.ok("error" in dora);
  assert.match(dora.error, /magnitude vector/u);
  assert.ok("error" in parseHyperparameters({ ...presetForm("quick"), qatBits: "7", qatGroupSize: "64" }));
});

test("raw text fields become the pretrain settings and need a replay file when the share is above 0", () => {
  const base = { ...presetForm("quick"), sequencePacking: false, pretrainReplayShare: "0.2", pretrainHeldOutShare: "0.1" };
  const missing = parseHyperparameters({ ...base, pretrainReplayFile: "" });
  assert.ok("error" in missing);
  assert.match(missing.error, /Choose a replay file/u);
  const ok = parseHyperparameters({ ...base, pretrainReplayFile: "/tmp/replay.txt" });
  assert.ok("value" in ok);
  assert.deepEqual(ok.value.pretrain, { replayShare: 0.2, heldOutShare: 0.1, replayFile: "/tmp/replay.txt" });
  const noReplay = parseHyperparameters({ ...base, pretrainReplayShare: "0", pretrainReplayFile: "" });
  assert.ok("value" in noReplay);
  assert.ok("error" in parseHyperparameters({ ...base, pretrainReplayFile: "/tmp/r.txt", sequencePacking: true }));
});

test("the mode line states the QAT layers the worker wrapped", () => {
  const line = jobTrainingModeLine({
    kind: "train",
    trainingMode: { fineTuneType: "lora", optimizer: "adam", trainableParameters: 1_000_000, totalParameters: 100_000_000, trainableTensors: 4, trainableBytes: 1, adapterModules: 8, magnitudeModules: 0, trainedLayers: 8, quantizedBase: false, qat: { bits: 4, groupSize: 64, wrappedLayers: 56, skippedLayers: 0 } },
  } as never);
  assert.match(line ?? "", /QAT 4-bit, group 64 \(56 layers fake-quantized, 0 skipped\)/u);
});

test("row 2795: the form carries the GRPO variant and a verifier file name into the job", () => {
  const grpo = { ...presetForm("quick"), method: "grpo", grpoVariant: "dapo" };
  const parsed = parseHyperparameters(grpo);
  assert.ok("value" in parsed);
  assert.equal(parsed.value.grpoVariant, "dapo");
  const withVerifier = parseHyperparameters({ ...grpo, grpoVerifier: "arithmetic_verifier.py" });
  assert.ok("value" in withVerifier);
  assert.equal(withVerifier.value.grpoVerifier, "arithmetic_verifier.py");
  const sft = parseHyperparameters({ ...presetForm("quick"), grpoVariant: "dapo" });
  assert.ok("error" in sft);
  assert.match(sft.error, /GRPO jobs only/u);
  const escaped = parseHyperparameters({ ...grpo, grpoVerifier: "../score.py" });
  assert.ok("error" in escaped);
});
