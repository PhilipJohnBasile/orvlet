#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Independent original BERT reranker CPU references; development only, no downloads."""

import argparse
import hashlib
import json
import math
from pathlib import Path
import time


TOLERANCE = 0.001
FROZEN = {
    2: ("cross-encoder/ms-marco-MiniLM-L6-v2", "233902d25c440f23af6f7d6e94d2946bac0bee0a"),
    64: ("cross-encoder/ms-marco-MiniLM-L4-v2", "777b2f369bc1c2f850df8bd367ed1654bda4497b"),
    186: ("cross-encoder/ms-marco-MiniLM-L12-v2", "7b0235231ca2674cb8ca8f022859a6eba2b1c968"),
    749: ("cross-encoder/ms-marco-TinyBERT-L2-v2", "81d1926f67cb8eee2c2be17ca9f793c7c3bd20cc"),
}
SCORING = {"identity": "bert-cross-encoder-logit", "sigmoid": "bert-cross-encoder-sigmoid"}


def hashes(folder):
    result = {}
    for path in sorted(folder.iterdir()):
        if path.is_file():
            with path.open("rb") as stream:
                result[path.name] = hashlib.file_digest(stream, "sha256").hexdigest()
    return result


def frozen_identity(rows, rank):
    if rank not in FROZEN:
        raise ValueError("Choose an explicitly frozen BERT reranker batch rank")
    matches = [row for row in rows if row.get("rank") == rank]
    if len(matches) != 1 or (matches[0].get("repository"), matches[0].get("revision")) != FROZEN[rank]:
        raise ValueError("The frozen rank, repository and revision mapping changed")
    return matches[0]


def activation(config):
    value = config.get("sbert_ce_default_activation_function")
    if value is None or value == "torch.nn.modules.activation.Sigmoid":
        return "sigmoid"
    if value == "torch.nn.modules.linear.Identity":
        return "identity"
    raise ValueError("Unsupported original CrossEncoder score activation")


def score(logit, mode):
    if isinstance(logit, bool) or not isinstance(logit, (int, float)) or not math.isfinite(logit):
        raise ValueError("Original logit must be a finite number")
    if mode == "identity":
        return float(logit)
    if mode != "sigmoid":
        raise ValueError("Unsupported original score activation")
    if logit >= 0:
        return 1 / (1 + math.exp(-logit))
    numerator = math.exp(logit)
    return numerator / (1 + numerator)


def inspect_configuration(config):
    if (config.get("model_type") != "bert"
            or config.get("architectures") != ["BertForSequenceClassification"]
            or config.get("auto_map") is not None
            or config.get("quantization") is not None
            or config.get("quantization_config") is not None
            or config.get("is_decoder") is True or config.get("add_cross_attention") is True
            or config.get("hidden_act") != "gelu"
            or config.get("position_embedding_type", "absolute") != "absolute"):
        raise ValueError("Expected the original dense, data-only BERT single-logit graph")
    labels = config.get("id2label")
    count = config.get("num_labels", len(labels) if isinstance(labels, dict) else None)
    if (isinstance(count, bool) or count != 1
            or (labels is not None and (not isinstance(labels, dict) or set(labels) != {"0"}))):
        raise ValueError("The original task head must have exactly one declared logit")
    positions = config.get("max_position_embeddings")
    if isinstance(positions, bool) or not isinstance(positions, int) or not 4 <= positions <= 512:
        raise ValueError("Unsupported original complete token window")
    return activation(config)


def cases(tokenizer, positions):
    samples = [
        {"name": "relevant-and-irrelevant", "query": "What is the capital of France?",
         "documents": ["Paris is the capital of France.", "A triangle has three sides.",
                       "Bananas are yellow fruit."], "expectedBestDocumentIndex": 0},
        {"name": "reordered-relevance", "query": "How many legs does a spider have?",
         "documents": ["Water freezes at zero degrees Celsius.", "A spider has eight legs.",
                       "The capital of France is Paris."], "expectedBestDocumentIndex": 1},
        {"name": "stable-ties", "query": "Where is Paris?",
         "documents": ["Paris is in France.", "Paris is in France.", "Paris is in France."]},
        {"name": "unicode", "query": "CAFÉ in Montréal 猫",
         "documents": ["Café visitors in Montréal enjoy tea.", "猫坐在垫子上。", "A quiet library."]},
        {"name": "empty-query", "query": "", "documents": ["A document."], "expectedNativeStatus": 400},
        {"name": "empty-document", "query": "A query", "documents": [""], "expectedNativeStatus": 400},
        {"name": "maximum-documents", "query": "Where is Paris?", "appCase": False,
         "documents": ["Paris is in France.", "A tree has leaves."] * 32},
    ]
    query = "city"
    unit = "city"
    if len(tokenizer.encode(unit, add_special_tokens=False)) != 1:
        raise ValueError("The deterministic complete-window word is not one original token")
    for count in range(positions, 0, -1):
        document = " ".join([unit] * count)
        length = len(tokenizer(query, text_pair=document, truncation=False, padding=False)["input_ids"])
        if length == positions:
            samples.append({"name": "complete-window", "query": query, "documents": [document]})
            break
    else:
        raise ValueError("Could not construct the exact original complete-window pair")
    return samples


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--rank", type=int, required=True, choices=sorted(FROZEN))
    parser.add_argument("--coverage", type=Path, default=Path(__file__).resolve().parents[1]
                        / "docs/model-coverage/hf2000-2026-10-06/coverage.jsonl")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Retain previous references; choose a fresh output file")
    row = frozen_identity([json.loads(line) for line in args.coverage.read_text().splitlines()], args.rank)
    required = {"config.json", "model.safetensors", "tokenizer.json", "tokenizer_config.json"}
    if not required.issubset({p.name for p in args.checkpoint.iterdir() if p.is_file()}):
        parser.error("The complete original safetensors/config/tokenizer files are required")
    if sorted(p.name for p in args.checkpoint.glob("*.safetensors")) != ["model.safetensors"]:
        parser.error("Choose the complete original single safetensors checkpoint")
    original_hashes = hashes(args.checkpoint)
    config = json.loads((args.checkpoint / "config.json").read_text())
    mode = inspect_configuration(config)
    import torch
    import transformers
    from safetensors.torch import load_file
    from transformers import AutoTokenizer, BertForSequenceClassification

    torch.set_num_threads(4)
    tokenizer = AutoTokenizer.from_pretrained(args.checkpoint, local_files_only=True, trust_remote_code=False)
    model, loading = BertForSequenceClassification.from_pretrained(args.checkpoint, local_files_only=True,
        trust_remote_code=False, weights_only=True, dtype=torch.float32,
        attn_implementation="eager", output_loading_info=True)
    state = load_file(args.checkpoint / "model.safetensors", device="cpu")
    position = "bert.embeddings.position_ids"
    if any(loading.get(key) for key in ("missing_keys", "mismatched_keys", "error_msgs")) or any(
            key != position for key in loading.get("unexpected_keys", [])):
        raise ValueError(f"Incomplete original task-head loading: {loading}")
    loaded = model.state_dict()
    if set(state) - {position} != set(loaded) - {position}:
        raise ValueError("The loaded original graph does not cover every original tensor")
    for key, value in state.items():
        if key == position:
            if value.dtype != torch.int64 or not torch.equal(value,
                    torch.arange(model.config.max_position_embeddings).reshape(1, -1)):
                raise ValueError("Unexpected original absolute-position buffer")
        elif value.dtype not in (torch.float16, torch.bfloat16, torch.float32) or not torch.equal(
                value.to(torch.float32), loaded[key]):
            raise ValueError(f"Original tensor changed while loading: {key}")
    model.to("cpu").eval()
    if any(p.dtype != torch.float32 or p.device.type != "cpu" for p in model.parameters()):
        raise ValueError("Reference must evaluate the complete original graph on CPU float32")
    report = {"rank": row["rank"], "repository": row["repository"], "revision": row["revision"],
        "checkpoint": str(args.checkpoint.resolve()), "activation": mode, "scoring": SCORING[mode],
        "tolerance": TOLERANCE, "artifactHashes": original_hashes,
        "coverageSHA256": hashlib.sha256(args.coverage.read_bytes()).hexdigest(),
        "reference": {"torch": torch.__version__, "transformers": transformers.__version__,
                      "device": "cpu", "dtype": "float32", "attention": "eager",
                      "maximumTokens": model.config.max_position_embeddings,
                      "tokenizerClass": type(tokenizer).__name__, "tokenizerIsFast": tokenizer.is_fast},
        "tensorReview": {"tensors": len(state), "allOriginalTensorsEqual": True,
                         "retainedPositionBuffer": position in state},
        "loading": {k: sorted(v) if isinstance(v, set) else v for k, v in loading.items()}, "cases": []}
    for case in cases(tokenizer, model.config.max_position_embeddings):
        case.update({"logits": [], "scores": [], "input_ids": [], "token_type_ids": [],
                     "pairTokens": [], "promptTokens": 0, "referenceSeconds": 0})
        for document in case["documents"]:
            encoded = tokenizer(case["query"], text_pair=document, return_tensors="pt",
                                truncation=False, padding=False, return_token_type_ids=True)
            ids = encoded["input_ids"][0].tolist()
            segments = encoded["token_type_ids"][0].tolist()
            if len(ids) > model.config.max_position_embeddings:
                raise ValueError("Reference case exceeds the untruncated complete token window")
            start = time.perf_counter()
            with torch.inference_mode():
                output = model(**encoded).logits
            if list(output.shape) != [1, 1]:
                raise ValueError("The original head did not return one logit")
            logit = float(output[0, 0])
            case["referenceSeconds"] += time.perf_counter() - start
            case["logits"].append(logit)
            case["scores"].append(score(logit, mode))
            case["input_ids"].append(ids)
            case["token_type_ids"].append(segments)
            case["pairTokens"].append({"input_ids": ids, "token_type_ids": segments,
                                       "attention_mask": encoded["attention_mask"][0].tolist()})
            case["promptTokens"] += len(ids)
        if "expectedBestDocumentIndex" in case:
            actual = sorted(range(len(case["scores"])), key=lambda i: (-case["scores"][i], i))[0]
            case["referenceBehavior"] = {"bestDocumentIndex": actual,
                "matchesKnownRelevantDocument": actual == case["expectedBestDocumentIndex"]}
        report["cases"].append(case)
    if hashes(args.checkpoint) != original_hashes:
        raise ValueError("An original checkpoint artifact changed during the reference run")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print(json.dumps({"rank": args.rank, "cases": len(report["cases"]), "activation": mode,
                      "tensorReview": report["tensorReview"]}))


if __name__ == "__main__":
    main()
