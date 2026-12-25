#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Convert data-only legacy BERT assets and record independent CPU references; development only."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import time


def hashes(folder):
    return {p.name: hashlib.file_digest(p.open("rb"), "sha256").hexdigest()
            for p in sorted(folder.iterdir()) if p.is_file()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--originals", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--coverage", type=Path, required=True)
    parser.add_argument("--ranks", type=int, nargs="+", required=True)
    parser.add_argument("--task", choices=["classify", "detect-replaced"], default="classify")
    parser.add_argument("--cases", type=Path, help="Optional rank-keyed inputs; each item is text or {text, text_pair}.")
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Choose a new output directory; original evidence is never replaced.")
    import torch
    import transformers
    from transformers import AutoModelForSequenceClassification, AutoModelForPreTraining, AutoTokenizer
    from safetensors.torch import load_file, save_file

    torch.set_num_threads(4)
    args.output.mkdir(parents=True)
    rows = [json.loads(line) for line in args.coverage.read_text().splitlines()]
    report = {"reference": {"torch": torch.__version__, "transformers": transformers.__version__,
              "device": "cpu", "dtype": "float32", "attention": "eager"},
              "tolerance": 0.001, "probabilityTolerance": 0.0001, "models": []}
    texts = {
        83: ["The company reported record profits and strong revenue growth.",
             "The company suffered a substantial loss and cut its forecast.",
             "The board meeting takes place on Tuesday."],
        576: ["I love this product. It is excellent!", "This product is terrible and broken.",
              "Ce produit est excellent, je suis très satisfait."],
        1600: ["Thank you for the thoughtful discussion.", "You are a stupid idiot and your ideas are garbage.",
               "We disagree, but I respect your opinion."],
    }
    if args.cases:
        texts = {int(rank): values for rank, values in json.loads(args.cases.read_text()).items()}
    for row in rows:
        if row["rank"] not in args.ranks:
            continue
        original = args.originals / row["repository"].replace("/", "--") / row["revision"]
        target = args.output / row["repository"].replace("/", "--") / row["revision"]
        target.mkdir(parents=True)
        original_hashes = hashes(original)
        config = json.loads((original / "config.json").read_text())
        allowed = (["ElectraForPreTraining"],) if args.task == "detect-replaced" else (["BertForSequenceClassification"], ["DistilBertForSequenceClassification"])
        if config.get("architectures") not in allowed or config.get("auto_map"):
            raise ValueError("Expected an original data-only checkpoint for the requested task")
        # Explicit weights-only loading never executes checkpoint pickle globals.
        if (original / "model.safetensors").exists():
            state = load_file(original / "model.safetensors", device="cpu")
            shutil.copyfile(original / "model.safetensors", target / "model.safetensors")
        else:
            state = torch.load(original / "pytorch_model.bin", map_location="cpu", weights_only=True)
            if not isinstance(state, dict) or not all(isinstance(k, str) and isinstance(v, torch.Tensor)
                                                     for k, v in state.items()):
                raise ValueError("Checkpoint must contain only named tensors")
            save_file({k: v.contiguous() for k, v in state.items()}, target / "model.safetensors")
        converted = load_file(target / "model.safetensors", device="cpu")
        if set(state) != set(converted) or any(a.dtype != converted[k].dtype or not torch.equal(a, converted[k])
                                              for k, a in state.items()):
            raise ValueError("Conversion changed a tensor")
        tokenizer = AutoTokenizer.from_pretrained(original, local_files_only=True, use_fast=False, trust_remote_code=False)
        fast = AutoTokenizer.from_pretrained(original, local_files_only=True, use_fast=True, trust_remote_code=False)
        fast.save_pretrained(target)
        fast = AutoTokenizer.from_pretrained(target, local_files_only=True, trust_remote_code=False)
        shutil.copyfile(original / "config.json", target / "config.json")
        loader = AutoModelForPreTraining if args.task == "detect-replaced" else AutoModelForSequenceClassification
        model, loading = loader.from_pretrained(original, local_files_only=True,
            trust_remote_code=False, weights_only=True, dtype=torch.float32, attn_implementation="eager", output_loading_info=True)
        inactive = {}
        if args.task == "detect-replaced" and config["embedding_size"] == config["hidden_size"]:
            prefix = "electra.embeddings_project."
            if any(key.startswith(prefix) for key in state):
                expected_projection = {prefix + "weight": [config["hidden_size"], config["embedding_size"]],
                                       prefix + "bias": [config["hidden_size"]]}
                if any(key not in state or list(state[key].shape) != shape for key, shape in expected_projection.items()):
                    raise ValueError("Incomplete published inactive ELECTRA projection")
                inactive = expected_projection
        position_buffer = "electra.embeddings.position_ids" if args.task == "detect-replaced" else "bert.embeddings.position_ids"
        if any(loading.get(key) for key in ("missing_keys", "mismatched_keys", "error_msgs")) or any(
                key != position_buffer and key not in inactive
                for key in loading.get("unexpected_keys", [])):
            raise ValueError(f"Incomplete original model loading: {loading}")
        if position_buffer in state and not torch.equal(state[position_buffer],
                torch.arange(model.config.max_position_embeddings).reshape(1, -1)):
            raise ValueError("Unexpected original absolute position buffer")
        model.to("cpu").eval()
        if any(p.dtype != torch.float32 or p.device.type != "cpu" for p in model.parameters()):
            raise ValueError("Reference must use float32 CPU computation")
        mode = "multi-label" if config.get("problem_type") == "multi_label_classification" else "single-label"
        result = {"rank": row["rank"], "repository": row["repository"], "revision": row["revision"],
            "architecture": config["architectures"][0], "task": args.task,
            "checkpoint": str(target.resolve()), "classification_mode": mode, "originalArtifactHashes": original_hashes,
            "conversion": {"tensorsExactlyEqual": True, "tensors": len(state), "inactiveOriginalTensors": inactive,
                "originalTokenizerClass": type(tokenizer).__name__, "convertedTokenizerClass": type(fast).__name__,
                "originalTokenizerIsFast": tokenizer.is_fast, "convertedTokenizerIsFast": fast.is_fast},
            "loading": {k: sorted(v) if isinstance(v, set) else v for k, v in loading.items()}, "cases": []}
        samples = texts[row["rank"]] + ["  CAFÉ visitors in MONTRÉAL enjoy tea.  ", "猫坐在垫子上。", "city " * 510]
        for sample in samples:
            text = sample if isinstance(sample, str) else sample["text"]
            pair = None if isinstance(sample, str) else sample.get("text_pair")
            encoded = tokenizer(text, text_pair=pair, return_tensors="pt", truncation=False, padding=False, return_token_type_ids=True)
            candidate = fast(text, text_pair=pair, return_tensors="pt", truncation=False, padding=False, return_token_type_ids=True)
            if set(encoded) != set(candidate) or any(not torch.equal(v, candidate[k]) for k, v in encoded.items()):
                raise ValueError("Original and converted tokenizer inputs differ")
            if encoded["input_ids"].shape[1] > model.config.max_position_embeddings:
                raise ValueError("Reference exceeds the complete position window")
            start = time.perf_counter()
            with torch.inference_mode():
                inputs = {k: v for k, v in encoded.items() if k != "token_type_ids" or config["model_type"] != "distilbert"}
                logits = model(**inputs).logits[0]
                probabilities = logits.sigmoid() if mode == "multi-label" or args.task == "detect-replaced" else logits.softmax(-1)
            indices = sorted(range(len(logits)), key=lambda i: (-float(probabilities[i]), i))
            result["cases"].append({"task": args.task, "text": text, **({"classification_mode": mode} if args.task == "classify" else {}),
                **({"text_pair": pair} if pair is not None else {}),
                "input_ids": encoded["input_ids"][0].tolist(), "token_type_ids": encoded["token_type_ids"][0].tolist(),
                "referenceSeconds": time.perf_counter() - start,
                "predictions": ([{"index": i, "label": model.config.id2label[i], "logit": float(logits[i]),
                                 "probability": float(probabilities[i])} for i in indices] if args.task == "classify" else
                    [{"position": i, "token_id": token_id, "token": tokenizer.convert_ids_to_tokens(token_id),
                      "special": token_id in tokenizer.all_special_ids, "logit": float(logits[i]),
                      "probability": float(probabilities[i])} for i, token_id in enumerate(encoded["input_ids"][0].tolist())])})
        if args.task == "detect-replaced":
            result.pop("classification_mode", None)
        if hashes(original) != original_hashes:
            raise ValueError("An original artifact changed")
        result["artifactHashes"] = hashes(target)
        report["models"].append(result)
        print(json.dumps({"rank": row["rank"], "cases": len(result["cases"]), "conversion": result["conversion"]}), flush=True)
        del model, state, converted
    if set(args.ranks) != {r["rank"] for r in report["models"]}:
        raise ValueError("A requested frozen rank was not exercised")
    (args.output / "reference.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
