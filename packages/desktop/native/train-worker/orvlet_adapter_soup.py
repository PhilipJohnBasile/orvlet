# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Weighted average of LoRA adapters of one base (specs/model-studio-soup-row2824.md).

Each adapter updates a projection by ``scale * lora_a @ lora_b`` (mlx-lm layout: a is in x r, b is r x out). The
weighted sum of the updates, ``sum_i w_i * scale_i * a_i @ b_i``, is itself a LoRA update of rank ``sum r_i``:
concatenate the ``a`` factors along the rank axis and the ``b`` factors (scaled by ``w_i * scale_i / scale_0``)
along theirs. Nothing is approximated, so the soup at weights (1, 0) behaves as adapter 0 and at (0, 1) as adapter 1.
"""
import json
import os
from pathlib import Path

REPORT_FORMAT = "orvlet.adapter-soup"


class SoupRefused(ValueError):
    """The adapters cannot be averaged; nothing was written."""


def _load(directory):
    import mlx.core as mx

    folder = Path(directory)
    config = json.loads((folder / "adapter_config.json").read_text(encoding="utf-8"))
    tensors = mx.load(str(folder / "adapters.safetensors"))
    params = config.get("lora_parameters") or {}
    rank = int(params.get("rank", 0))
    scale = float(params.get("scale", 1.0))
    if rank <= 0:
        raise SoupRefused("%s has no LoRA rank in adapter_config.json." % folder)
    return config, tensors, rank, scale


def soup(directories, weights, out):
    import mlx.core as mx

    if len(directories) < 2 or len(directories) != len(weights):
        raise SoupRefused("Give two or more adapters and one weight each.")
    loaded = [_load(directory) for directory in directories]
    first_config, first_tensors, _, scale0 = loaded[0]
    names = sorted(first_tensors)
    for index, (config, tensors, _, _) in enumerate(loaded[1:], start=1):
        if sorted(tensors) != names:
            raise SoupRefused("Adapter %d trains different layers than adapter 0, so they cannot be averaged." % index)
        for key in ("model", "base_model"):
            if config.get(key) != first_config.get(key):
                raise SoupRefused("Adapter %d was trained on another base model." % index)
    merged = {}
    for name in names:
        if name.endswith(".lora_a"):
            merged[name] = mx.concatenate([tensors[name] for _, tensors, _, _ in loaded], axis=1)
        elif name.endswith(".lora_b"):
            parts = [tensors[name] * (float(weight) * scale / scale0) for weight, (_, tensors, _, scale) in zip(weights, loaded)]
            merged[name] = mx.concatenate(parts, axis=0)
        else:
            raise SoupRefused("Unexpected tensor %s in an adapter; only LoRA factors are averaged." % name)
    for name in names:
        if name.endswith(".lora_a") and merged[name].shape[1] != sum(rank for _, _, rank, _ in loaded):
            raise SoupRefused("Adapters use different ranks in different layers; average adapters with one uniform rank.")
    folder = Path(out)
    folder.mkdir(parents=True, exist_ok=True)
    config = json.loads(json.dumps(first_config))
    config.setdefault("lora_parameters", {})["rank"] = sum(rank for _, _, rank, _ in loaded)
    config["lora_parameters"]["scale"] = scale0
    temporary = folder / ".partial-adapters.safetensors"
    mx.save_safetensors(str(temporary), merged)
    os.replace(temporary, folder / "adapters.safetensors")
    (folder / "adapter_config.json").write_text(json.dumps(config, indent=1), encoding="utf-8")
    return {"format": REPORT_FORMAT, "adapters": [str(d) for d in directories], "weights": [float(w) for w in weights], "rank": config["lora_parameters"]["rank"], "tensors": len(merged)}


def run(config_path, emit):
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    try:
        emit("soup", result=soup(config["adapters"], config["weights"], config["out"]))
    except SoupRefused as error:
        emit("error", message=str(error)[:4000])
