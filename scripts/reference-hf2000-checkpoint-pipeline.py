#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Derive original single-window outputs from retained independent CPU pooled vectors."""

import argparse
import hashlib
import json
import math
from pathlib import Path


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(4 << 20):
            result.update(block)
    return result.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-reference", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Preserve existing references; choose a fresh output path.")
    report = json.loads(args.source_reference.read_text())
    if report["reference"]["device"] != "cpu" or report["reference"]["dtype"] != "float32":
        raise ValueError("Requires independent float32 CPU reference data.")
    report["sourceReferenceSHA256"] = digest(args.source_reference)
    report["referenceDerivation"] = "First original CPU pooled window with checkpoint module normalization; no Orvlet output used."
    report["productPolicy"] = "Original checkpoint sentence pipeline: trim/lowercase, truncate, declared pooling and optional Normalize."
    for model in report["models"]:
        directory = Path(model["checkpoint"])
        for name, expected in model["artifactHashes"].items():
            if digest(directory / name) != expected:
                raise ValueError(f"Checkpoint changed: {model['repository']}/{name}")
        tokenizer = json.loads((directory / "tokenizer_config.json").read_text())
        if tokenizer.get("truncation_side", "right") != "right":
            raise ValueError("Retained first windows cannot serve as a left-truncation reference.")
        modules = json.loads((directory / "modules.json").read_text())
        kinds = [module["type"] for module in modules]
        expected = ["sentence_transformers.models.Transformer", "sentence_transformers.models.Pooling"]
        if modules != model["modules"] or kinds not in [expected, expected + ["sentence_transformers.models.Normalize"]]:
            raise ValueError("Requires the original admitted Transformer/Pooling/Normalize graph.")
        normalize = len(modules) == 3
        pooling = {
            "pooling_mode_mean_tokens": "mean",
            "pooling_mode_cls_token": "first",
            "pooling_mode_lasttoken": "last",
        }.get(model["pooling"])
        if pooling is None:
            raise ValueError("The checkpoint pooling mode needs an explicit reference adapter.")
        model["checkpointNormalize"] = normalize
        for case in model["cases"]:
            first = case["windows"][0]
            raw = first["originalPooledVector"]
            if not raw or not all(math.isfinite(value) for value in raw):
                raise ValueError("CPU pooled vectors must be finite and nonempty.")
            scale = max(math.sqrt(sum(value * value for value in raw)), 1e-12) if normalize else 1
            case["vector"] = [value / scale for value in raw]
            case["tokens"] = len(first["input_ids"])
            case["windows"] = [first]
        model["expectedPipeline"] = {"profile": "checkpoint", "input_policy": "truncate",
            "token_limit": model["maximumTokens"], "truncation_side": "right",
            "pooling": pooling,
            "normalization": "l2" if normalize else "none"}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print(json.dumps({"models": len(report["models"]), "rawPipelines": sum(not model["checkpointNormalize"] for model in report["models"])}))


if __name__ == "__main__":
    main()
