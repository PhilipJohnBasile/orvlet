#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Original CPU float32 CLIP rank-13 zero-shot classification reference; development only, no downloads.

Re-runs the accepted rank-13 task scope (specs/hf2000-native-coverage.md): the exact pinned original
PyTorch checkpoint, the checkpoint's own tokenizer and image processor, the trained logit scale and the
five frozen prompts over the three pinned scikit-image photographs. It hashes every checkpoint file it
reads so the reference binds the artifact hashes it actually used.

Usage: python -I reference-hf2000-clip-classification.py CHECKPOINT_DIR IMAGE_DIR OUT_JSON
"""

import argparse
import hashlib
import json
import math
from pathlib import Path

REPOSITORY = "openai/clip-vit-base-patch32"
REVISION = "3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268"
PROMPTS = [
    "a photograph of an astronaut",
    "a photograph of a cat",
    "a photograph of a cup of coffee",
    "a photograph of a camera",
    "a photograph of a dog",
]
# Image SHA-256 values and gold labels frozen by the accepted run
# (docs/parity-workstreams/receipts/native-clip-t5-progress-2026-10-08-v318/public-combined-rank13-summary-02.json).
CASES = [
    ("astronaut.png", "88431cd9653ccd539741b555fb0a46b61558b301d4110412b5bc28b5e3ea6cb5", 0),
    ("chelsea.png", "596aa1e7cb875eb79f437e310381d26b338a81c2da23439704a73c4651e8c4bb", 1),
    ("coffee.png", "cc02f8ca188b167c775a7101b5d767d1e71792cf762c33d6fa15a4599b5a8de7", 2),
]


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def softmax(values):
    top = max(values)
    exps = [math.exp(value - top) for value in values]
    total = math.fsum(exps)
    return [value / total for value in exps]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("images", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()

    import PIL
    import torch
    import transformers
    from PIL import Image
    from transformers import CLIPModel, CLIPProcessor

    torch.set_num_threads(2)
    torch.manual_seed(0)
    checkpoint_hashes = {path.name: sha256(path) for path in sorted(args.checkpoint.iterdir()) if path.is_file()}
    model = CLIPModel.from_pretrained(args.checkpoint, dtype=torch.float32, use_safetensors=False).eval()
    # The original slow processor resizes with Pillow bicubic. Transformers 5 defaults to a torchvision
    # backend whose resampling differs (a 2026-10-20 attempt measured 0.022 logit drift), so pin Pillow.
    processor = CLIPProcessor.from_pretrained(args.checkpoint, backend="pil")
    text = processor.tokenizer(PROMPTS, padding=True, return_tensors="pt")
    cases = []
    with torch.inference_mode():
        for name, expected_hash, gold in CASES:
            path = args.images / name
            if sha256(path) != expected_hash:
                raise ValueError(f"{name} does not match the frozen image SHA-256")
            image = Image.open(path).convert("RGB")
            pixels = processor.image_processor(images=image, return_tensors="pt")["pixel_values"]
            output = model(input_ids=text["input_ids"], attention_mask=text["attention_mask"], pixel_values=pixels)
            logits = [float(value) for value in output.logits_per_image[0].tolist()]
            probabilities = softmax(logits)
            best = max(range(len(logits)), key=lambda index: logits[index])
            cases.append({
                "image": name,
                "imageSHA256": expected_hash,
                "goldIndex": gold,
                "bestIndex": best,
                "logits": logits,
                "probabilities": probabilities,
                "pixelValuesSHA256": hashlib.sha256(pixels.numpy().astype("<f4").tobytes()).hexdigest(),
            })
    result = {
        "schemaVersion": 1,
        "repository": REPOSITORY,
        "revision": REVISION,
        "device": "CPU float32 eager original public CLIP graph",
        "threads": 2,
        "python": __import__("sys").version.split()[0],
        "torch": torch.__version__,
        "transformers": transformers.__version__,
        "pillow": PIL.__version__,
        "imageProcessor": type(processor.image_processor).__name__,
        "checkpointArtifactSHA256": checkpoint_hashes,
        "prompts": PROMPTS,
        "promptInputIDs": [[int(token) for token, keep in zip(ids, mask) if keep]
                           for ids, mask in zip(text["input_ids"].tolist(), text["attention_mask"].tolist())],
        "logitScale": float(model.logit_scale.item()),
        "cases": cases,
    }
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps({"bestIndices": [case["bestIndex"] for case in cases], "logitScale": result["logitScale"]}))


if __name__ == "__main__":
    main()
