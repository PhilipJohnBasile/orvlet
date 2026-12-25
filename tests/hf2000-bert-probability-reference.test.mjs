// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = process.env.ORVLET_BERT_GATE_ROOT ?? fileURLToPath(new URL("../", import.meta.url));
const setup = String.raw`
import copy, importlib.util, json, math, os, pathlib, sys
sys.dont_write_bytecode = True
source = os.environ.get("ORVLET_BERT_PROBABILITY_SOURCE", "scripts/reference-hf2000-bert-tasks.py")
spec = importlib.util.spec_from_file_location("original_probability_reference", source)
ref = importlib.util.module_from_spec(spec); spec.loader.exec_module(ref)
def rejected(function):
    try:
        function()
    except (ValueError, TypeError, KeyError, AttributeError):
        return True
    return False
def reference_pair():
    old = {"rank": 113, "repository": ref.FROZEN[113][0], "revision": ref.FROZEN[113][1],
           "tolerance": .001, "probabilityTolerance": .00001,
           "artifactHashes": {name: "a" * 64 for name in
               ["model.safetensors", "config.json", "tokenizer.json", "tokenizer_config.json"]},
           "reference": {"torch": "original-version", "transformers": "original-version", "device": "cpu",
                         "dtype": "float32", "attention": "eager", "publicClass": "BertForPreTraining"},
           "cases": [{"name": "single-mask", "task": "fill-mask", "text": "[MASK]", "top_k": 2,
                      "input_ids": [101, 103, 102], "token_type_ids": [0, 0, 0], "attention_mask": [1, 1, 1],
                      "predictions": [{"position": 1, "candidates": [
                          {"token_id": 7, "token": "seven", "text": "seven", "logit": 2., "probability": .75},
                          {"token_id": 8, "token": "eight", "text": "eight", "logit": 1., "probability": .25}]}]},
                     {"name": "sentence-pair-0", "task": "next-sentence", "text": "First.", "text_pair": "Second.",
                      "input_ids": [101, 10, 102, 11, 102], "token_type_ids": [0, 0, 0, 1, 1],
                      "attention_mask": [1, 1, 1, 1, 1], "predictions": [
                          {"index": 0, "label": "IsNext", "logit": 2., "probability": .75},
                          {"index": 1, "label": "NotNext", "logit": 1., "probability": .25}]}],
           "cancellationCase": {"text": "original complete cancellation input", "top_k": 50}}
    current = copy.deepcopy(old)
    current["reference"]["probabilityNormalization"] = ref.PROBABILITY_NORMALIZATION
    for case in current["cases"]:
        for prediction in case["predictions"]:
            candidates = prediction["candidates"] if case["task"] == "fill-mask" else [prediction]
            for candidate in candidates:
                candidate["originalFloat32Probability"] = candidate["probability"]
                candidate["probability"] += .000001 if candidate["probability"] > .5 else -.000001
    return current, old
`;

function python(source) {
  const result = spawnSync("python3", ["-c", setup + "\n" + source], {
    cwd: root, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test("known analytic full-vector softmax uses stable CPU double postprocessing", () => {
  const result = python(`
logits = [0., math.log(2.), math.log(3.)]; old = [.16666667, .33333334, .50000001]
logits_before, old_before = logits.copy(), old.copy()
values, audit = ref.stable_probabilities(logits, old, 3)
assert all(abs(value - expected) < 1e-15 for value, expected in zip(values, [1/6, 1/3, 1/2]))
assert logits == logits_before and old == old_before
assert audit["stableSum"] == 1. and audit["originalFloat32Sum"] == math.fsum(old)
assert audit["maximumAbsoluteCorrection"] == max(abs(a-b) for a, b in zip(old, values))
assert audit["vectorSize"] == 3 and audit["normalizationDtype"] == "float64"
assert audit["originalLogitDtype"] == "float32" and audit["neuralDtypeUnchanged"] is True
assert "torch" not in sys.modules and "transformers" not in sys.modules
print(json.dumps(audit))`);
  assert.equal(result.method, "stable-full-vector-softmax");
  assert.equal(result.implementation, "python-stdlib-math-exp-fsum");
  assert.equal(result.originalFloat32ProbabilitiesPreserved, true);
});

test("normalization is finite across extreme offsets and retains deterministic uniform ties", () => {
  const result = python(`
shifted, _ = ref.stable_probabilities([10000., 9999., -10000.], [.7, .3, 0.], 3)
base, _ = ref.stable_probabilities([0., -1., -20000.], [.7, .3, 0.], 3)
assert shifted == base and abs(shifted[0] - 1/(1+math.exp(-1))) < 1e-15
assert math.fsum(shifted) == 1. and all(math.isfinite(value) for value in shifted)
uniform, _ = ref.stable_probabilities([0., 0., 0.], [1/3, 1/3, 1/3], 3)
assert ref.preserved_probability_ranking([1/3, 1/3, 1/3], uniform, 3) == [0, 1, 2]
print(json.dumps(shifted))`);
  assert.equal(result[2], 0);
});

test("all 28996 original logits normalize the entire vocabulary and expose biased float32 mass", () => {
  const result = python(`
size = 28996; old = [(1/size) * 1.00002] * size
values, audit = ref.stable_probabilities([0.] * size, old, size)
assert len(values) == size and all(value == 1/size for value in values)
assert audit["originalFloat32Sum"] > 1.00001
assert abs(audit["stableSum"] - 1.) < 1e-15
assert audit["maximumAbsoluteCorrection"] == abs(old[0] - values[0])
assert ref.preserved_probability_ranking(old, values, 10) == list(range(10))
print(json.dumps(audit))`);
  assert.equal(result.vectorSize, 28996);
  assert.ok(result.maximumAbsoluteCorrection > 0);
});

test("malformed, partial or nonfinite full vectors cannot become a probability oracle", () => {
  const result = python(`
inputs = [([], [], 0), ([0.], [1.], 1), ([0., 1.], [.5], 2), ([0., 1.], [.5, .5], True),
          ([0., 1.], [.5, .5], 262145), ([True, 1.], [.5, .5], 2), (["0", 1.], [.5, .5], 2),
          ([[0.], 1.], [.5, .5], 2), ([float("nan"), 1.], [.5, .5], 2),
          ([float("inf"), 1.], [.5, .5], 2), ([float("-inf"), 1.], [.5, .5], 2),
          ([0., 1.], [float("nan"), .5], 2), ([0., 1.], [float("inf"), .5], 2),
          ([0., 1.], [-.1, .5], 2), ([0., 1.], [1.1, .5], 2), ([0., 1.], [True, .5], 2), ([0., 1.], [0., 0.], 2)]
print(json.dumps([rejected(lambda item=item: ref.stable_probabilities(*item)) for item in inputs]))`);
  assert.equal(result.length, 17);
  assert.ok(result.every(Boolean));
});

test("float32 rounding ties that would change original top-k identity are rejected", () => {
  const result = python(`
values, _ = ref.stable_probabilities([0., .00000001], [.5, .5], 2)
assert values[1] > values[0]
good, _ = ref.stable_probabilities([math.log(.1), math.log(.2), math.log(.7)], [.1, .2, .7], 3)
assert ref.preserved_probability_ranking([.1, .2, .7], good, 2) == [2, 1]
print(json.dumps([rejected(lambda: ref.preserved_probability_ranking([.5, .5], values, 1)),
                 rejected(lambda: ref.preserved_probability_ranking([.5], values, 1)),
                 rejected(lambda: ref.preserved_probability_ranking([.5, .5], values, True))]))`);
  assert.deepEqual(result, [true, true, true]);
});

test("fresh references preserve old inputs, raw logits, ordered identity and every old probability", () => {
  const result = python(`
current, old = reference_pair(); untouched = copy.deepcopy(old)
ref.preserve_previous_reference(current, old)
assert old == untouched
mutations = []
for key, value in [("rank", 878), ("repository", "different/model"), ("revision", "b" * 40),
                   ("artifactHashes", {}), ("tolerance", .01), ("probabilityTolerance", .001)]:
    bad = copy.deepcopy(current); bad[key] = value; mutations.append(bad)
for key, value in [("dtype", "float64"), ("device", "mps"), ("torch", "different-version")]:
    bad = copy.deepcopy(current); bad["reference"][key] = value; mutations.append(bad)
for key, value in [("text", "changed input"), ("input_ids", [101, 104, 102]), ("token_type_ids", [0, 1, 0]),
                   ("top_k", 1), ("attention_mask", [1, 0, 1])]:
    bad = copy.deepcopy(current); bad["cases"][0][key] = value; mutations.append(bad)
for key, value in [("token_id", 9), ("token", "other"), ("text", "other"), ("logit", 2.00000001),
                   ("originalFloat32Probability", .75000001)]:
    bad = copy.deepcopy(current); bad["cases"][0]["predictions"][0]["candidates"][0][key] = value; mutations.append(bad)
bad = copy.deepcopy(current); bad["cases"][0]["predictions"][0]["candidates"].reverse(); mutations.append(bad)
bad = copy.deepcopy(current); bad["cases"][1]["predictions"][1]["label"] = "IsNext"; mutations.append(bad)
bad = copy.deepcopy(current); bad["cases"][1]["predictions"][1]["originalFloat32Probability"] = .2; mutations.append(bad)
bad = copy.deepcopy(current); bad["cancellationCase"]["top_k"] = 10; mutations.append(bad)
print(json.dumps([rejected(lambda bad=bad: ref.preserve_previous_reference(bad, old)) for bad in mutations]))`);
  assert.equal(result.length, 23);
  assert.ok(result.every(Boolean));
});

test("legacy receipts stay unchanged and optional forensic fields remain compatible with current admission", () => {
  const result = python(`
current, old = reference_pair()
legacy = copy.deepcopy(old); legacy.pop("rank")
legacy["repository"], legacy["revision"] = ref.FROZEN[6]
legacy["cases"] = legacy["cases"][:1]; legacy.pop("cancellationCase")
legacy["reference"] = {"device": "cpu", "dtype": "float32"}
original = copy.deepcopy(legacy)
gate_spec = importlib.util.spec_from_file_location("gate", "scripts/verify-hf2000-bert-tasks.py")
gate = importlib.util.module_from_spec(gate_spec); gate_spec.loader.exec_module(gate)
assert gate.validate_reference(legacy)["legacy"] is True
forensic = copy.deepcopy(legacy)
forensic["reference"]["probabilityNormalization"] = ref.PROBABILITY_NORMALIZATION
for candidate in forensic["cases"][0]["predictions"][0]["candidates"]:
    candidate["originalFloat32Probability"] = candidate["probability"]
assert gate.validate_reference(forensic)["legacy"] is True
bound = copy.deepcopy(forensic); bound["rank"] = 6
ref.preserve_previous_reference(bound, legacy)
assert legacy == original
wrong = copy.deepcopy(legacy); wrong["revision"] = "b" * 40
print(json.dumps([legacy == original, rejected(lambda: ref.preserve_previous_reference(bound, wrong))]))`);
  assert.deepEqual(result, [true, true]);
});

test("the proposed generator cannot overwrite original reference receipts", () => {
  const result = python(`
import subprocess, tempfile
with tempfile.TemporaryDirectory() as directory:
    output = pathlib.Path(directory) / "receipt.json"; output.write_text("preserved original receipt")
    child = subprocess.run([sys.executable, source, "--rank", "113", "--checkpoint", directory,
                            "--output", str(output)], capture_output=True, text=True)
    print(json.dumps({"refused": child.returncode != 0, "reason": "Retain previous references" in child.stderr,
                      "unchanged": output.read_text() == "preserved original receipt"}))`);
  assert.deepEqual(result, { refused: true, reason: true, unchanged: true });
});
