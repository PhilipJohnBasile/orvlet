#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Development-only complete original BERT CPU references; no downloads or remote code."""

import argparse
import hashlib
import json
import math
from pathlib import Path
import struct
import time


TOLERANCE = 0.001
PROBABILITY_TOLERANCE = 0.00001
FROZEN = {
    6: ("google-bert/bert-base-uncased", "86b5e0934494bd15c9632b12f734a8a67f723594"),
    113: ("google-bert/bert-base-cased", "cd5ef92a9fb2f889e972770a36d4ed042daf221e"),
    878: ("google-bert/bert-base-german-cased", "0b061b4f7ce140d10dce6b6bd8a77da8ec80931b"),
    255: ("google-bert/bert-base-chinese", "8f23c25b06e129b6c986331a13d8d025a92cf0ea"),
}
FROZEN_VOCABULARY = {6: 30522, 113: 28996, 878: 30000, 255: 21128}

PROBABILITY_NORMALIZATION = {
    "method": "stable-full-vector-softmax",
    "implementation": "python-stdlib-math-exp-fsum",
    "originalLogitDtype": "float32",
    "normalizationDtype": "float64",
    "neuralDtypeUnchanged": True,
    "originalFloat32ProbabilitiesPreserved": True,
    "ranking": "original-float32-descending-index-ascending-must-match-stable-ranking",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def finite_vector(values, size, probabilities=False):
    require(integer(size) and 2 <= size <= 262144 and isinstance(values, (list, tuple))
            and len(values) == size, "Complete original probability/logit vector shape changed")
    require(all(isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
                and (not probabilities or 0 <= value <= 1) for value in values),
            "Original probability/logit vector must contain finite scalar numbers")


def stable_probabilities(logits, original_probabilities, size):
    """Normalize original float32 logits after neural execution; retain Torch probabilities as evidence."""
    finite_vector(logits, size)
    finite_vector(original_probabilities, size, probabilities=True)
    original_sum = math.fsum(original_probabilities)
    require(original_sum > 0, "Original float32 probability mass must be positive")
    maximum = max(logits)
    exponential = [math.exp(value - maximum) for value in logits]
    denominator = math.fsum(exponential)
    require(math.isfinite(denominator) and denominator >= 1, "Stable full-vector normalization is invalid")
    probabilities = [value / denominator for value in exponential]
    stable_sum = math.fsum(probabilities)
    require(all(math.isfinite(value) and 0 <= value <= 1 for value in probabilities)
            and abs(stable_sum - 1) <= 1e-12, "Stable full-vector probabilities must sum to one")
    return probabilities, {**PROBABILITY_NORMALIZATION, "vectorSize": size,
        "originalFloat32Sum": original_sum, "stableSum": stable_sum,
        "maximumAbsoluteCorrection": max(abs(old - new) for old, new in zip(original_probabilities, probabilities))}


def preserved_probability_ranking(original_probabilities, probabilities, count):
    size = len(probabilities) if isinstance(probabilities, (list, tuple)) else 0
    finite_vector(original_probabilities, size, probabilities=True)
    finite_vector(probabilities, size, probabilities=True)
    require(integer(count) and 1 <= count <= size, "Original candidate count changed")
    original_order = sorted(range(size), key=lambda index: (-original_probabilities[index], index))[:count]
    stable_order = sorted(range(size), key=lambda index: (-probabilities[index], index))[:count]
    require(original_order == stable_order,
            "Stable normalization changes original candidate ordering; preserve old receipt and report adverse tie")
    return original_order


def preserve_previous_reference(report, previous):
    """Reject any change beyond probability postprocessing before saving a fresh reference."""
    require(isinstance(previous, dict), "Previous original reference must be an object")
    previous_rank = previous.get("rank")
    if previous_rank is None and (previous.get("repository"), previous.get("revision")) == FROZEN[6]:
        previous_rank = 6
    require(integer(previous_rank) and report["rank"] == previous_rank, "Previous original rank changed")
    for key in ("repository", "revision", "artifactHashes", "tolerance", "probabilityTolerance"):
        require(report[key] == previous.get(key), "Previous original reference identity changed: " + key)
    old_metadata = previous.get("reference")
    require(isinstance(old_metadata, dict), "Previous original CPU metadata is required")
    for key in ("torch", "transformers", "device", "dtype", "attention", "publicClass", "maximumTokens", "vocabulary", "maskTokenId"):
        if key in old_metadata:
            require(report["reference"].get(key) == old_metadata[key], "Previous original CPU metadata changed: " + key)
    old_cases = previous.get("cases")
    require(isinstance(old_cases, list) and len(report["cases"]) == len(old_cases), "Previous original cases changed")
    for current, old in zip(report["cases"], old_cases):
        for key in ("name", "task", "text", "text_pair", "top_k", "input_ids", "token_type_ids", "attention_mask",
                    "windowUnit", "expectedInputTokens", "expectedMaskCount"):
            require(current.get(key) == old.get(key), "Previous original case input changed: " + key)
        current_predictions, old_predictions = current.get("predictions"), old.get("predictions")
        require(isinstance(old_predictions, list) and isinstance(current_predictions, list)
                and len(current_predictions) == len(old_predictions), "Previous original prediction count changed")
        for new_item, old_item in zip(current_predictions, old_predictions):
            if current["task"] == "fill-mask":
                require(new_item.get("position") == old_item.get("position"), "Previous original mask position changed")
                new_candidates, old_candidates = new_item.get("candidates"), old_item.get("candidates")
                require(isinstance(old_candidates, list) and isinstance(new_candidates, list)
                        and len(new_candidates) == len(old_candidates), "Previous original candidate count changed")
                pairs = zip(new_candidates, old_candidates)
                keys = ("token_id", "token", "text", "logit")
            else:
                pairs = [(new_item, old_item)]
                keys = ("index", "label", "logit")
            for new_candidate, old_candidate in pairs:
                require(all(new_candidate.get(key) == old_candidate.get(key) for key in keys),
                        "Previous original candidate identity/order/decoding/raw logit changed")
                require(new_candidate.get("originalFloat32Probability") ==
                        old_candidate.get("originalFloat32Probability", old_candidate.get("probability")),
                        "Previous original float32 probability evidence changed")
    if "cancellationCase" in previous:
        require(report.get("cancellationCase") == previous["cancellationCase"], "Previous original cancellation input changed")


def hashes(folder):
    result = {}
    for path in sorted(folder.iterdir()):
        if path.is_file():
            with path.open("rb") as stream:
                result[path.name] = hashlib.file_digest(stream, "sha256").hexdigest()
    return result


def frozen_identity(rows, rank):
    require(integer(rank) and rank in FROZEN, "Choose an explicitly frozen original BERT batch rank")
    matches = [row for row in rows if row.get("rank") == rank]
    require(len(matches) == 1 and (matches[0].get("repository"), matches[0].get("revision")) == FROZEN[rank],
            "Frozen original rank, repository or revision changed")
    return matches[0]


def normalized_name(name):
    return name.replace(".LayerNorm.gamma", ".LayerNorm.weight").replace(".LayerNorm.beta", ".LayerNorm.bias")


def inspect_original_graph(config, header):
    require(config.get("model_type") == "bert" and config.get("architectures") in
            (["BertForMaskedLM"], ["BertForPreTraining"]) and config.get("auto_map") is None
            and config.get("quantization") is None and config.get("quantization_config") is None
            and config.get("is_decoder") is not True and config.get("add_cross_attention") is not True
            and config.get("hidden_act") == "gelu" and config.get("position_embedding_type", "absolute") == "absolute"
            and config.get("tie_word_embeddings", True) is True, "Expected the complete original tied dense BERT pretraining graph")
    keys = [normalized_name(name) for name in header if name != "__metadata__"]
    require(len(keys) == len(set(keys)), "Conflicting original LayerNorm aliases")
    tensors = {normalized_name(name): value for name, value in header.items() if name != "__metadata__"}
    d, inter, layers, vocab, pos, types = [config.get(key) for key in
        ("hidden_size", "intermediate_size", "num_hidden_layers", "vocab_size", "max_position_embeddings", "type_vocab_size")]
    require(all(integer(value) for value in (d, inter, layers, vocab, pos, types))
            and d == 768 and inter == 3072 and layers == 12 and config.get("num_attention_heads") == 12
            and 4 <= vocab <= 262144 and pos == 512 and types == 2, "Original reviewed BERT batch geometry changed")
    expected = {"bert.embeddings.word_embeddings.weight": [vocab, d],
        "bert.embeddings.position_embeddings.weight": [pos, d], "bert.embeddings.token_type_embeddings.weight": [types, d],
        "bert.embeddings.LayerNorm.weight": [d], "bert.embeddings.LayerNorm.bias": [d],
        "bert.pooler.dense.weight": [d, d], "bert.pooler.dense.bias": [d],
        "cls.predictions.transform.dense.weight": [d, d], "cls.predictions.transform.dense.bias": [d],
        "cls.predictions.transform.LayerNorm.weight": [d], "cls.predictions.transform.LayerNorm.bias": [d],
        "cls.predictions.bias": [vocab], "cls.seq_relationship.weight": [2, d], "cls.seq_relationship.bias": [2]}
    for layer in range(layers):
        prefix = f"bert.encoder.layer.{layer}."
        for name in ("attention.self.query", "attention.self.key", "attention.self.value", "attention.output.dense"):
            expected[prefix + name + ".weight"] = [d, d]; expected[prefix + name + ".bias"] = [d]
        for name in ("attention.output.LayerNorm", "output.LayerNorm"):
            expected[prefix + name + ".weight"] = [d]; expected[prefix + name + ".bias"] = [d]
        expected[prefix + "intermediate.dense.weight"] = [inter, d]; expected[prefix + "intermediate.dense.bias"] = [inter]
        expected[prefix + "output.dense.weight"] = [d, inter]; expected[prefix + "output.dense.bias"] = [d]
    aliases = {"cls.predictions.decoder.weight": "bert.embeddings.word_embeddings.weight",
               "cls.predictions.decoder.bias": "cls.predictions.bias"}
    for alias, source in aliases.items():
        if alias in tensors:
            expected[alias] = expected[source]
    if "bert.embeddings.position_ids" in tensors:
        expected["bert.embeddings.position_ids"] = [1, pos]
    require(set(tensors) == set(expected), "Incomplete original encoder, MLM/pooler/NSP tensor graph")
    for name, entry in tensors.items():
        require(isinstance(entry, dict) and entry.get("shape") == expected[name]
                and entry.get("dtype") == ("I64" if name == "bert.embeddings.position_ids" else "F32"),
                "Original tensor shape or float32 identity changed: " + name)
    return {"tensors": tensors, "aliases": aliases, "maximumTokens": pos, "vocabulary": vocab}


def tokenized(tokenizer, text, second=None):
    return tokenizer(text, text_pair=second, truncation=False, padding=False, return_token_type_ids=True)


def full_window_case(tokenizer, unit, maximum, masks, top_k, name):
    ids = tokenizer.encode(unit, add_special_tokens=False)
    require(len(ids) == 1 and ids[0] not in tokenizer.all_special_ids, "Long-input unit must be one original nonspecial token")
    for count in range(maximum, -1, -1):
        text = " ".join([unit] * count + [tokenizer.mask_token] * masks)
        encoded = tokenized(tokenizer, text)
        if len(encoded["input_ids"]) == maximum:
            require(encoded["input_ids"].count(tokenizer.mask_token_id) == masks, "Original complete-window mask count changed")
            return {"name": name, "task": "fill-mask", "text": text, "top_k": top_k,
                    "windowUnit": unit, "expectedMaskCount": masks, "expectedInputTokens": maximum}
    raise ValueError("Cannot construct the untruncated original complete window")


def make_cases(tokenizer, rank, maximum=512):
    require(integer(rank) and rank in FROZEN and maximum == 512, "Cases require an exact frozen original 512-token checkpoint")
    if rank == 878:
        unit = "Stadt"
        ordinary = ["Die Hauptstadt von Deutschland ist [MASK].", "Die [MASK] sitzt auf der [MASK].",
                    "Café Gäste in München sprechen [MASK].", "Berlin und berlin liegen in [MASK]."]
        pairs = [("Die Sonne ging am Morgen auf.", "Die Menschen wachten auf."),
                 ("Die Sonne ging am Morgen auf.", "Ein Dreieck hat drei Seiten.")]
    elif rank == 255:
        unit = "我"
        ordinary = ["中国的首都是[MASK]。", "水包含两个[MASK]原子和一个[MASK]原子。",
                    "Café 在北京提供[MASK]。", "Berlin 和 berlin 位于[MASK]。"]
        pairs = [("早上太阳升起来了。", "人们醒来开始新的一天。"),
                 ("早上太阳升起来了。", "三角形有三条边。")]
    else:
        unit = "city"
        ordinary = ["The capital of France is [MASK].", "Water contains two [MASK] atoms and one [MASK] atom.",
                    "Café visitors in Montréal speak [MASK].", "Berlin and berlin are in [MASK]."]
        pairs = [("The sun rose in the morning.", "People woke up and started their day."),
                 ("The sun rose in the morning.", "A triangle has three sides.")]
    cases = [{"name": name, "task": "fill-mask", "text": text, "top_k": 10}
             for name, text in zip(("single-mask", "multiple-masks", "unicode-accents", "original-casing"), ordinary)]
    cases += [{"name": f"sentence-pair-{index}", "task": "next-sentence", "text": first, "text_pair": second}
              for index, (first, second) in enumerate(pairs)]
    cases.append(full_window_case(tokenizer, unit, maximum, 8, 10, "eight-masks-full-window"))
    cases.append(full_window_case(tokenizer, unit, maximum, 1, 10, "complete-window"))
    cancellation = full_window_case(tokenizer, unit, maximum, 8, 50, "registered-cancellation")
    return cases, cancellation


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--rank", type=int, default=6, choices=sorted(FROZEN))
    parser.add_argument("--coverage", type=Path, default=Path(__file__).resolve().parents[1] / "docs/model-coverage/hf2000-2026-10-06/coverage.jsonl")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--previous-reference", type=Path, help="Require exact prior inputs, raw outputs and candidate identity before saving")
    args = parser.parse_args()
    require(not args.output.exists(), "Retain previous references; choose a fresh output file")
    previous_bytes = args.previous_reference.read_bytes() if args.previous_reference else None
    previous = json.loads(previous_bytes) if previous_bytes is not None else None
    if args.previous_reference:
        require(isinstance(previous, dict), "Previous original reference must be an object")
    row = frozen_identity([json.loads(line) for line in args.coverage.read_text().splitlines()], args.rank)
    before = hashes(args.checkpoint)
    require({"model.safetensors", "config.json", "tokenizer.json", "tokenizer_config.json"}.issubset(before), "Complete original assets are required")
    require(sorted(path.name for path in args.checkpoint.glob("*.safetensors")) == ["model.safetensors"], "Choose one complete original safetensors file")
    config = json.loads((args.checkpoint / "config.json").read_text())
    with (args.checkpoint / "model.safetensors").open("rb") as source:
        length = struct.unpack("<Q", source.read(8))[0]
        require(0 < length <= 4 << 20, "Bounded original safetensors header required")
        graph = inspect_original_graph(config, json.loads(source.read(length)))
    require(graph["vocabulary"] == FROZEN_VOCABULARY[args.rank], "Original frozen checkpoint vocabulary changed")
    import torch
    import transformers
    from safetensors.torch import load_file
    from transformers import AutoTokenizer, BertForPreTraining

    torch.set_num_threads(4)
    tokenizer = AutoTokenizer.from_pretrained(args.checkpoint, local_files_only=True, trust_remote_code=False)
    model, loading = BertForPreTraining.from_pretrained(args.checkpoint, local_files_only=True, trust_remote_code=False,
        weights_only=True, dtype=torch.float32, attn_implementation="eager", output_loading_info=True)
    require(not any(loading.get(key) for key in ("missing_keys", "unexpected_keys", "mismatched_keys", "error_msgs")), "Incomplete original task-head loading")
    original = load_file(args.checkpoint / "model.safetensors", device="cpu")
    normalized = {normalized_name(key): value for key, value in original.items()}
    require(len(normalized) == len(original), "Original alias collision during loading")
    loaded = model.state_dict()
    position = "bert.embeddings.position_ids"
    expected_loaded = set(normalized) - {position} | set(graph["aliases"])
    require(set(loaded) - {position} == expected_loaded, "Loaded public graph does not cover every original tensor")
    for name, value in normalized.items():
        if name == position:
            require(value.dtype == torch.int64 and torch.equal(value, torch.arange(512).reshape(1, -1)), "Original position buffer changed")
        else:
            require(value.dtype == torch.float32 and torch.equal(value, loaded[name]), "Original tensor changed while loading: " + name)
    for alias, source in graph["aliases"].items():
        require(torch.equal(loaded[alias], normalized[source]), "Original tied decoder alias changed: " + alias)
    model.to("cpu").eval()
    require(all(parameter.device.type == "cpu" and parameter.dtype == torch.float32 for parameter in model.parameters()), "Reference must be CPU float32")
    cases, cancellation = make_cases(tokenizer, args.rank, graph["maximumTokens"])
    for case in [*cases, cancellation]:
        encoded = tokenized(tokenizer, case["text"], case.get("text_pair"))
        case["input_ids"] = encoded["input_ids"]; case["token_type_ids"] = encoded["token_type_ids"]
        case["attention_mask"] = encoded["attention_mask"]
        require(len(case["input_ids"]) <= 512, "Original complete window exceeded")
    for case in cases:
        encoded = {key: torch.tensor([case[key]], dtype=torch.long) for key in ("input_ids", "token_type_ids", "attention_mask")}
        start = time.perf_counter()
        with torch.inference_mode():
            output = model(**encoded)
        case["referenceSeconds"] = time.perf_counter() - start
        if case["task"] == "fill-mask":
            require(list(output.prediction_logits.shape) == [1, len(case["input_ids"]), graph["vocabulary"]], "Original MLM output shape changed")
            predictions = []
            for position, token in enumerate(case["input_ids"]):
                if token != tokenizer.mask_token_id:
                    continue
                tensor_logits = output.prediction_logits[0, position]
                logits = tensor_logits.tolist()
                original_probabilities = torch.softmax(tensor_logits, dim=-1).tolist()
                probabilities, normalization = stable_probabilities(logits, original_probabilities, graph["vocabulary"])
                ranked = preserved_probability_ranking(original_probabilities, probabilities, case["top_k"])
                candidates = []
                for token_id in ranked:
                    filled = case["input_ids"].copy(); filled[position] = token_id
                    candidates.append({"token_id": token_id, "token": tokenizer.convert_ids_to_tokens(token_id),
                        "logit": logits[token_id], "probability": probabilities[token_id],
                        "originalFloat32Probability": original_probabilities[token_id],
                        "text": tokenizer.decode(filled, skip_special_tokens=True)})
                predictions.append({"position": position, "candidates": candidates, "probabilityNormalization": normalization})
            require(1 <= len(predictions) <= 8, "Original MLM masks changed")
            case["predictions"] = predictions
        else:
            require(list(output.seq_relationship_logits.shape) == [1, 2], "Original NSP head shape changed")
            tensor_logits = output.seq_relationship_logits[0]
            logits = tensor_logits.tolist()
            original_probabilities = torch.softmax(tensor_logits, dim=-1).tolist()
            probabilities, normalization = stable_probabilities(logits, original_probabilities, 2)
            ranked = preserved_probability_ranking(original_probabilities, probabilities, 2)
            case["predictions"] = [{"index": index, "label": ["IsNext", "NotNext"][index],
                "logit": logits[index], "probability": probabilities[index],
                "originalFloat32Probability": original_probabilities[index]} for index in ranked]
            case["probabilityNormalization"] = normalization
    require(hashes(args.checkpoint) == before, "Original artifacts changed during reference execution")
    report = {"rank": row["rank"], "repository": row["repository"], "revision": row["revision"], "checkpoint": str(args.checkpoint.resolve()),
        "reference": {"torch": torch.__version__, "transformers": transformers.__version__, "device": "cpu", "dtype": "float32",
                      "attention": "eager", "publicClass": "BertForPreTraining", "maximumTokens": 512, "vocabulary": graph["vocabulary"],
                      "maskTokenId": tokenizer.mask_token_id, "probabilityNormalization": PROBABILITY_NORMALIZATION,
                      "loading": {key: sorted(value) if isinstance(value, set) else value for key, value in loading.items()}},
        "tensorReview": {"originalTensors": len(original), "completeOriginalMLMPoolerNSP": True, "allOriginalTensorsEqual": True,
                         "legacyLayerNormAliases": sum(normalized_name(name) != name for name in original)},
        "tolerance": TOLERANCE, "probabilityTolerance": PROBABILITY_TOLERANCE,
        "cases": cases, "cancellationCase": cancellation, "artifactHashes": before,
        "coverageSHA256": hashlib.sha256(args.coverage.read_bytes()).hexdigest()}
    if previous is not None:
        preserve_previous_reference(report, previous)
        require(args.previous_reference.read_bytes() == previous_bytes, "Previous original reference changed during execution")
        report["previousReferenceSHA256"] = hashlib.sha256(previous_bytes).hexdigest()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x") as target:
        target.write(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print(json.dumps({"rank": args.rank, "cases": len(cases), "tensorReview": report["tensorReview"]}))


if __name__ == "__main__":
    main()
