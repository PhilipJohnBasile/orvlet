// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = process.env.ORVLET_BERT_GATE_ROOT ?? fileURLToPath(new URL("../", import.meta.url));
const setup = String.raw`
import copy, importlib.util, json, math, re, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("gate", "scripts/verify-hf2000-bert-tasks.py")
gate = importlib.util.module_from_spec(spec); spec.loader.exec_module(gate)
ref = gate.original
class Tokenizer:
    mask_token = "[MASK]"
    mask_token_id = 103
    all_special_ids = [100, 101, 102, 103]
    def encode(self, text, add_special_tokens=False):
        words = re.findall(r"\[MASK\]|(?:(?!\[MASK\])\S)+", text)
        ids = [103 if word == "[MASK]" else 17 for word in words]
        return [101] + ids + [102] if add_special_tokens else ids
    def __call__(self, text, text_pair=None, **kwargs):
        assert kwargs == {"truncation": False, "padding": False, "return_token_type_ids": True}
        first = self.encode(text)
        if text_pair is None:
            ids, segments = [101] + first + [102], [0] * (len(first) + 2)
        else:
            second = self.encode(text_pair)
            ids = [101] + first + [102] + second + [102]
            segments = [0] * (len(first) + 2) + [1] * (len(second) + 1)
        return {"input_ids": ids, "token_type_ids": segments, "attention_mask": [1] * len(ids)}
def fixture(rank=113):
    repository, revision = ref.FROZEN[rank]
    cases, cancellation = ref.make_cases(Tokenizer(), rank)
    for case in [*cases, cancellation]:
        case.update(ref.tokenized(Tokenizer(), case["text"], case.get("text_pair")))
    for case in cases:
        if case["task"] == "fill-mask":
            case["predictions"] = [{"position": position, "candidates": [
                {"token_id": 20 + index, "token": "token" + str(index), "text": "filled text " + str(index),
                 "logit": float(10 - index), "probability": (10 - index) / 100}
                for index in range(case["top_k"])]}
                for position, value in enumerate(case["input_ids"]) if value == 103]
        else:
            case["predictions"] = [{"index": 0, "label": "IsNext", "logit": 2., "probability": .75},
                                   {"index": 1, "label": "NotNext", "logit": 1., "probability": .25}]
    return {"rank": rank, "repository": repository, "revision": revision,
            "tolerance": .001, "probabilityTolerance": .00001,
            "reference": {"publicClass": "BertForPreTraining", "device": "cpu", "dtype": "float32",
                          "attention": "eager", "maximumTokens": 512, "vocabulary": ref.FROZEN_VOCABULARY[rank], "maskTokenId": 103},
            "tensorReview": {"completeOriginalMLMPoolerNSP": True, "allOriginalTensorsEqual": True},
            "artifactHashes": {name: "a" * 64 for name in
                ["model.safetensors", "config.json", "tokenizer.json", "tokenizer_config.json"]},
            "cases": cases, "cancellationCase": cancellation}
def response(case):
    return {"object": "encoder_prediction", "model": "bert-task:/original", "task": case["task"],
            "input_ids": copy.deepcopy(case["input_ids"]), "token_type_ids": copy.deepcopy(case["token_type_ids"]),
            "usage": {"prompt_tokens": len(case["input_ids"]), "total_tokens": len(case["input_ids"])},
            "predictions": copy.deepcopy(case["predictions"])}
def graph():
    config = {"model_type": "bert", "architectures": ["BertForMaskedLM"], "hidden_act": "gelu",
              "hidden_size": 768, "intermediate_size": 3072, "num_hidden_layers": 12,
              "num_attention_heads": 12, "vocab_size": 256, "max_position_embeddings": 512, "type_vocab_size": 2}
    shapes = {"bert.embeddings.word_embeddings.weight": [256, 768],
              "bert.embeddings.position_embeddings.weight": [512, 768],
              "bert.embeddings.token_type_embeddings.weight": [2, 768],
              "bert.embeddings.LayerNorm.weight": [768], "bert.embeddings.LayerNorm.bias": [768],
              "bert.pooler.dense.weight": [768, 768], "bert.pooler.dense.bias": [768],
              "cls.predictions.transform.dense.weight": [768, 768], "cls.predictions.transform.dense.bias": [768],
              "cls.predictions.transform.LayerNorm.weight": [768], "cls.predictions.transform.LayerNorm.bias": [768],
              "cls.predictions.bias": [256], "cls.seq_relationship.weight": [2, 768], "cls.seq_relationship.bias": [2]}
    for index in range(12):
        prefix = f"bert.encoder.layer.{index}."
        for name in ["attention.self.query", "attention.self.key", "attention.self.value", "attention.output.dense"]:
            shapes[prefix + name + ".weight"] = [768, 768]; shapes[prefix + name + ".bias"] = [768]
        for name in ["attention.output.LayerNorm", "output.LayerNorm"]:
            shapes[prefix + name + ".weight"] = [768]; shapes[prefix + name + ".bias"] = [768]
        shapes[prefix + "intermediate.dense.weight"] = [3072, 768]; shapes[prefix + "intermediate.dense.bias"] = [3072]
        shapes[prefix + "output.dense.weight"] = [768, 3072]; shapes[prefix + "output.dense.bias"] = [768]
    return config, {name: {"shape": shape, "dtype": "F32"} for name, shape in shapes.items()}
def rejected(function):
    try:
        function()
    except (ValueError, TypeError, KeyError, AttributeError):
        return True
    return False
`;

function python(source) {
  const result = spawnSync("python3", ["-c", setup + "\n" + source], {
    cwd: root,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test("frozen ranks preserve exact checkpoint revisions and reject duplicate mappings", () => {
  const result = python(`
rows = [{"rank": rank, "repository": repo, "revision": rev} for rank, (repo, rev) in ref.FROZEN.items()]
assert all(ref.frozen_identity(rows, row["rank"]) == row for row in rows)
wrong = copy.deepcopy(rows); wrong[1]["revision"] = "b" * 40
print(json.dumps([rejected(lambda: ref.frozen_identity(wrong, 113)),
                 rejected(lambda: ref.frozen_identity(rows + [rows[1]], 113)),
                 rejected(lambda: ref.frozen_identity(rows, True)),
                 rejected(lambda: ref.frozen_identity(rows, 2550))]))`);
  assert.deepEqual(result, [true, true, true, true]);
});

test("complete pretraining admission refuses missing MLM, pooler and NSP original tensors", () => {
  const result = python(`
config, header = graph()
assert len(ref.inspect_original_graph(config, header)["tensors"]) == 206
mutations = []
for name in ["cls.predictions.bias", "cls.predictions.transform.dense.weight", "bert.pooler.dense.bias",
             "cls.seq_relationship.weight", "cls.seq_relationship.bias"]:
    bad = copy.deepcopy(header); del bad[name]; mutations.append(bad)
bad = copy.deepcopy(header); bad["cls.seq_relationship.weight"]["shape"] = [1, 768]; mutations.append(bad)
bad = copy.deepcopy(header); bad["cls.predictions.bias"]["dtype"] = "F16"; mutations.append(bad)
bad = copy.deepcopy(header); bad["classifier.weight"] = {"shape": [2, 768], "dtype": "F32"}; mutations.append(bad)
print(json.dumps([rejected(lambda bad=bad: ref.inspect_original_graph(config, bad)) for bad in mutations]))`);
  assert.equal(result.length, 8);
  assert.ok(result.every(Boolean));
});

test("legacy LayerNorm names and published tied decoder aliases retain complete graph identity", () => {
  const result = python(`
config, header = graph()
legacy = {name.replace(".LayerNorm.weight", ".LayerNorm.gamma").replace(".LayerNorm.bias", ".LayerNorm.beta"): item
          for name, item in header.items()}
assert ref.inspect_original_graph(config, legacy)["tensors"] == header
aliased = copy.deepcopy(header)
aliased["cls.predictions.decoder.weight"] = copy.deepcopy(header["bert.embeddings.word_embeddings.weight"])
aliased["cls.predictions.decoder.bias"] = copy.deepcopy(header["cls.predictions.bias"])
aliased["bert.embeddings.position_ids"] = {"shape": [1, 512], "dtype": "I64"}
assert len(ref.inspect_original_graph(config, aliased)["tensors"]) == 209
conflict = copy.deepcopy(legacy); conflict["bert.embeddings.LayerNorm.weight"] = header["bert.embeddings.LayerNorm.weight"]
bad_alias = copy.deepcopy(aliased); bad_alias["cls.predictions.decoder.bias"]["shape"] = [255]
bad_position = copy.deepcopy(aliased); bad_position["bert.embeddings.position_ids"]["dtype"] = "F32"
print(json.dumps([rejected(lambda: ref.inspect_original_graph(config, conflict)),
                 rejected(lambda: ref.inspect_original_graph(config, bad_alias)),
                 rejected(lambda: ref.inspect_original_graph(config, bad_position))]))`);
  assert.deepEqual(result, [true, true, true]);
});

test("dense original geometry, activation and public graph stay bounded", () => {
  const result = python(`
config, header = graph()
patches = [{"model_type": "electra"}, {"architectures": ["BertModel"]}, {"architectures": ["BertForSequenceClassification"]},
           {"auto_map": {}}, {"quantization_config": {}}, {"hidden_act": "relu"}, {"is_decoder": True},
           {"add_cross_attention": True}, {"position_embedding_type": "relative_key"}, {"tie_word_embeddings": False},
           {"tie_word_embeddings": "true"}, {"hidden_size": True}, {"num_hidden_layers": 13}, {"max_position_embeddings": 513}]
print(json.dumps([rejected(lambda patch=patch: ref.inspect_original_graph({**config, **patch}, header)) for patch in patches]))`);
  assert.equal(result.length, 14);
  assert.ok(result.every(Boolean));
});

test("language-specific complete-window and cancellation cases use original tokenization", () => {
  const result = python(`
items = []
for rank in [113, 878, 255]:
    reference = fixture(rank); assert gate.validate_reference(reference)["rank"] == rank
    windows = reference["cases"][-2:]
    assert all(len(case["input_ids"]) == 512 for case in windows)
    assert [len(case["predictions"]) for case in windows] == [8, 1]
    cancel = reference["cancellationCase"]
    items.append({"unit": windows[0]["windowUnit"], "cancelTokens": len(cancel["input_ids"]),
                  "cancelMasks": cancel["input_ids"].count(103), "topK": cancel["top_k"]})
class SplitUnit(Tokenizer):
    def encode(self, text, add_special_tokens=False): return [17, 18]
assert rejected(lambda: ref.full_window_case(SplitUnit(), "Stadt", 512, 8, 50, "bad"))
print(json.dumps(items))`);
  assert.deepEqual(result.map((item) => item.unit), ["city", "Stadt", "我"]);
  assert.ok(result.every((item) => item.cancelTokens === 512 && item.cancelMasks === 8 && item.topK === 50));
});

test("new references bind complete original CPU evidence, assets and fixed bounds", () => {
  const result = python(`
mutations = []
for patch in [{"rank": 878}, {"revision": "b" * 40}, {"tolerance": .01}, {"probabilityTolerance": .001},
              {"artifactHashes": {}}, {"artifactHashes": {"../model.safetensors": "a" * 64}}, {"tensorReview": {}}]:
    bad = fixture(); bad.update(patch); mutations.append(bad)
for patch in [{"publicClass": "BertForMaskedLM"}, {"device": "mps"}, {"dtype": "float16"}, {"attention": "sdpa"},
              {"vocabulary": True}, {"maskTokenId": True}, {"vocabulary": 0}, {"maskTokenId": ref.FROZEN_VOCABULARY[113]}]:
    bad = fixture(); bad["reference"].update(patch); mutations.append(bad)
bad = fixture(); bad["cases"].pop(); mutations.append(bad)
bad = fixture(); bad["cancellationCase"]["input_ids"].pop(); mutations.append(bad)
bad = fixture(); bad["cancellationCase"]["top_k"] = 10; mutations.append(bad)
print(json.dumps([rejected(lambda bad=bad: gate.validate_reference(bad)) for bad in mutations]))`);
  assert.equal(result.length, 18);
  assert.ok(result.every(Boolean));
});

test("legacy rank-six receipts retain only their exact established identity", () => {
  const result = python(`
legacy = fixture(6); del legacy["rank"]; del legacy["tensorReview"]; del legacy["cancellationCase"]
legacy["reference"] = {"device": "cpu", "dtype": "float32"}; legacy["cases"] = legacy["cases"][:2]
assert gate.validate_reference(legacy)["legacy"] is True
bad = copy.deepcopy(legacy); bad["repository"], bad["revision"] = ref.FROZEN[113]
bad_revision = copy.deepcopy(legacy); bad_revision["revision"] = "b" * 40
print(json.dumps([rejected(lambda: gate.validate_reference(bad)), rejected(lambda: gate.validate_reference(bad_revision))]))`);
  assert.deepEqual(result, [true, true]);
});

test("original top-k, stable ties, mask positions and complete NSP labels reject partial references", () => {
  const result = python(`
reference = fixture(); metadata = reference["reference"]
mutations = []
for index in [0, 4]:
    bad = copy.deepcopy(reference["cases"][index]); bad["predictions"].pop(); mutations.append(bad)
bad = copy.deepcopy(reference["cases"][0]); bad["predictions"][0]["candidates"].reverse(); mutations.append(bad)
bad = copy.deepcopy(reference["cases"][0]); bad["predictions"][0]["candidates"][1]["token_id"] = 20; mutations.append(bad)
bad = copy.deepcopy(reference["cases"][0]); bad["predictions"][0]["position"] += 1; mutations.append(bad)
bad = copy.deepcopy(reference["cases"][0]); bad["predictions"][0]["candidates"][0]["probability"] = float("nan"); mutations.append(bad)
bad = copy.deepcopy(reference["cases"][4]); bad["predictions"][1]["label"] = "IsNext"; mutations.append(bad)
bad = copy.deepcopy(reference["cases"][4]); bad["predictions"][1]["probability"] = .75; mutations.append(bad)
bad = copy.deepcopy(reference["cases"][4]); bad["token_type_ids"][-1] = 0; mutations.append(bad)
ties = copy.deepcopy(reference["cases"][0]); candidates = ties["predictions"][0]["candidates"]
candidates[0]["probability"] = candidates[1]["probability"]
gate.validate_case(ties, metadata)
candidates[0], candidates[1] = candidates[1], candidates[0]; mutations.append(ties)
print(json.dumps([rejected(lambda bad=bad: gate.validate_case(bad, metadata)) for bad in mutations]))`);
  assert.equal(result.length, 10);
  assert.ok(result.every(Boolean));
});

test("complete native responses compare every multilingual mask and NSP prediction", () => {
  const result = python(`
results = []
for rank in [6, 113, 878, 255]:
    reference = fixture(rank)
    for case in reference["cases"]:
        results.append(gate.validate_response(response(case), case, "bert-task:/original"))
assert "torch" not in sys.modules and "transformers" not in sys.modules
print(json.dumps(results))`);
  assert.equal(result.length, 32);
  assert.ok(result.every((item) => item.maximumAbsoluteError === 0 && item.maximumProbabilityError === 0));
});

test("a later mask candidate cannot hide score, probability, identity or decoding drift", () => {
  const result = python(`
case = fixture()["cases"][-2]
good = response(case)
good["predictions"][-1]["candidates"][-1]["logit"] += .0005
good["predictions"][-1]["candidates"][-1]["probability"] += .000005
assert gate.validate_response(good, case, "bert-task:/original")["maximumAbsoluteError"] > 0
mutations = []
for key, value in [("logit", 1.002), ("probability", .01002), ("token_id", 99), ("token", "other"),
                   ("text", "incorrect decoded text"), ("logit", float("inf")), ("probability", float("nan"))]:
    bad = response(case); bad["predictions"][-1]["candidates"][-1][key] = value; mutations.append(bad)
bad = response(case); bad["predictions"][-1]["candidates"].pop(); mutations.append(bad)
bad = response(case); bad["predictions"][-1]["candidates"].reverse(); mutations.append(bad)
print(json.dumps([rejected(lambda bad=bad: gate.validate_response(bad, case, "bert-task:/original")) for bad in mutations]))`);
  assert.equal(result.length, 9);
  assert.ok(result.every(Boolean));
});

test("native malformed complete IDs, segments, usage and task identity fail explicitly", () => {
  const result = python(`
case = fixture()["cases"][0]; mutations = []
for key, value in [("object", "list"), ("model", "bert-task:/different"), ("task", "classify")]:
    bad = response(case); bad[key] = value; mutations.append(bad)
bad = response(case); bad["input_ids"] = bad["input_ids"][:-1]; mutations.append(bad)
bad = response(case); bad["input_ids"][0] = float(bad["input_ids"][0]); mutations.append(bad)
bad = response(case); bad["token_type_ids"][0] = False; mutations.append(bad)
bad = response(case); bad["usage"]["prompt_tokens"] = float(bad["usage"]["prompt_tokens"]); mutations.append(bad)
bad = response(case); bad["predictions"][0]["position"] = float(bad["predictions"][0]["position"]); mutations.append(bad)
print(json.dumps([rejected(lambda bad=bad: gate.validate_response(bad, case, "bert-task:/original")) for bad in mutations]))`);
  assert.equal(result.length, 8);
  assert.ok(result.every(Boolean));
});

test("the original generator rejects receipt overwrite before importing model packages", () => {
  const result = python(`
import pathlib, subprocess, tempfile
with tempfile.TemporaryDirectory() as directory:
    output = pathlib.Path(directory) / "receipt.json"; output.write_text("preserved original receipt")
    child = subprocess.run([sys.executable, "scripts/reference-hf2000-bert-tasks.py", "--rank", "113",
                            "--checkpoint", directory, "--output", str(output)], capture_output=True, text=True)
    print(json.dumps({"rejected": child.returncode != 0, "reason": "Retain previous references" in child.stderr,
                      "unchanged": output.read_text() == "preserved original receipt"}))`);
  assert.deepEqual(result, { rejected: true, reason: true, unchanged: true });
});
