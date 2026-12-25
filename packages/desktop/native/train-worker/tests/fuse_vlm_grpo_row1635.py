# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Acceptance helper for row 1635: fuse a GRPO vision-language LoRA bundle into a copy of its base model.

    python3 fuse_vlm_grpo_row1635.py <base-model-folder> <adapter-bundle> <output-folder>

The Orvlet Engine applies LoRA adapters to text models only, so to ask the trained model an image
question in a real chat request the adapter is merged into a new model folder: every adapted language
linear weight becomes ``W + scale * (lora_a @ lora_b).T`` (the exact update the LoRA layer adds), every
other file is copied unchanged. The base folder is never modified. Not a product path.
"""

import hashlib
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def main():
    import mlx.core as mx
    import orvlet_vlm_grpo as vlm_grpo
    import orvlet_vlm_training as vlm

    base, bundle, output = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    manifest = vlm.verify_bundle(bundle)
    config = json.loads((bundle / vlm.ADAPTER_CONFIG_NAME).read_text())
    scale = float(config["lora_parameters"]["scale"])
    adapter = mx.load(str(bundle / vlm.ADAPTER_NAME))
    model, _ = vlm_grpo._load_model(str(base))
    if output.exists():
        shutil.rmtree(output)
    shutil.copytree(base, output, symlinks=False, ignore=shutil.ignore_patterns("*.safetensors", "model.safetensors.index.json"))
    weight_files = sorted(base.glob("*.safetensors"))
    if len(weight_files) != 1:
        raise SystemExit("expected one weights file")
    original = mx.load(str(weight_files[0]))
    # Map each internal parameter name to the file's key with the model's own sanitize step.
    internal_to_file = {}
    for key in original:
        sanitized = model.sanitize({key: original[key]})
        for name in sanitized:
            internal_to_file[name] = key
    merged = dict(original)
    changed = 0
    for name in sorted(adapter):
        if not name.endswith(".lora_a"):
            continue
        layer = name[: -len(".lora_a")]
        delta = (scale * (adapter[name].astype(mx.float32) @ adapter[layer + ".lora_b"].astype(mx.float32))).T
        file_key = internal_to_file.get(layer + ".weight")
        if file_key is None:
            raise SystemExit("no base weight for %s" % layer)
        weight = original[file_key]
        if tuple(weight.shape) != tuple(delta.shape):
            raise SystemExit("shape mismatch for %s: %s vs %s" % (layer, weight.shape, delta.shape))
        merged[file_key] = (weight.astype(mx.float32) + delta).astype(weight.dtype)
        changed += 1
    mx.save_safetensors(str(output / weight_files[0].name), merged, metadata={"format": "mlx"})
    digest = hashlib.sha256((output / weight_files[0].name).read_bytes()).hexdigest()
    print(json.dumps({"fusedLayers": changed, "adapterSha256": manifest["bundle"][vlm.ADAPTER_NAME], "fusedWeightsSha256": digest, "output": str(output)}))


if __name__ == "__main__":
    main()
