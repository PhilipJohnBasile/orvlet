# SPDX-License-Identifier: Apache-2.0
"""Row 2786 real run: merge a real Qwen3-0.6B with two noise-perturbed copies by every method, then load and generate.

  ORVLET_ROW2786_MODEL=<mlx bf16 folder> ORVLET_ROW2786_QUANT=<4bit folder> python3 run_merge_real_row2786.py <out.json> <scratch dir>
"""
import json
import os
import resource
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import mlx.core as mx
from mlx_lm import generate, load

import orvlet_merge as om
import orvlet_merge_methods as mm

NOISE = 0.02


def perturbed_copy(source, target, seed):
    """A stand-in fine-tune: every 2-D weight gets Gaussian noise of NOISE x its own RMS."""
    folder = Path(target)
    folder.mkdir(parents=True)
    for name in ("config.json", "tokenizer.json", "tokenizer_config.json", "vocab.json", "merges.txt", "added_tokens.json", "special_tokens_map.json"):
        if (Path(source) / name).is_file():
            shutil.copy2(Path(source) / name, folder / name)
    weights = mx.load(str(Path(source) / "model.safetensors"))
    key = mx.random.key(seed)
    out = {}
    for index, (name, value) in enumerate(sorted(weights.items())):
        if value.ndim == 2:
            f = value.astype(mx.float32)
            noise = mx.random.normal(f.shape, key=mx.random.split(key, index + 2)[1]) * (mx.sqrt(mx.mean(f * f)) * NOISE)
            value = (f + noise).astype(value.dtype)
        out[name] = value
        mx.eval(value)
    mx.save_safetensors(str(folder / "model.safetensors"), out, metadata={"format": "pt"})
    return str(folder)


def sample(folder):
    model, tokenizer = load(folder)
    prompt = tokenizer.apply_chat_template([{"role": "user", "content": "What is the capital of France? Answer in one sentence."}],
                                           add_generation_prompt=True, enable_thinking=False)
    return generate(model, tokenizer, prompt=prompt, max_tokens=24)


def main(out_path, scratch):
    source, quant = os.environ["ORVLET_ROW2786_MODEL"], os.environ["ORVLET_ROW2786_QUANT"]
    scratch = Path(scratch)
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    a, b = perturbed_copy(source, scratch / "variant-a", 1), perturbed_copy(source, scratch / "variant-b", 2)
    report = {"model": source, "noise": NOISE, "baseSample": sample(source), "methods": {}, "refusals": {}}
    for method in mm.METHODS:
        started = time.time()
        folder = str(scratch / ("merged-" + method))
        summary = om.merge([a, b], folder, method, base_dir=source if method in mm.NEEDS_BASE else None,
                           params={"seed": 7, "density": 0.3, "drop": 0.5})
        elapsed = time.time() - started
        top = summary["tensorsByDifference"][:3]
        report["methods"][method] = {
            "seconds": round(elapsed, 1), "tensors": summary["tensorCount"],
            "topTensors": [{k: t[k] for k in ("name", "maxRelativeDifference")} for t in top],
            "sample": sample(folder), "sizeBytes": (Path(folder) / "model.safetensors").stat().st_size,
        }
        shutil.rmtree(folder)
        print(method, report["methods"][method]["sample"][:80].replace("\n", " "), flush=True)
    try:
        om.merge([source, quant], str(scratch / "refused-quantized"), "linear")
        report["refusals"]["quantizedVsBf16"] = "NOT REFUSED"
    except om.MergeRefused as error:
        report["refusals"]["quantizedVsBf16"] = str(error)
    report["peakRssMiB"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**20)
    Path(out_path).write_text(json.dumps(report, indent=2))
    shutil.rmtree(scratch, ignore_errors=True)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
