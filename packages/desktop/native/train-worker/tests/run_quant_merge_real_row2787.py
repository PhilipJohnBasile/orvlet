# SPDX-License-Identifier: Apache-2.0
"""Row 2787 real run: merge two real MLX 4-bit checkpoints group by group and score the result beside both parents.

  ORVLET_ROW2787_MODEL=<mlx bf16 folder> python3 run_quant_merge_real_row2787.py <out.json> <scratch dir>
Run through `lane.sh gpu`. The parents are two noise-perturbed 4-bit conversions of one 0.6B model (a stand-in for two
fine-tunes). The merged folder is written directly as U32 weights with float16 scales/biases; a naive baseline
(dequantize both parents to 16-bit on disk, merge, requantize) is measured with the same held-out loss.
"""
import json
import os
import resource
import shutil
import struct
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

HELD = [
    "The harbor master recorded a rising tide at dawn before the shift change.",
    "A pilot boat signalled the night ferry after the storm warning.",
    "The customs clerk inspected forty crates of salt under the old lantern.",
    "Two broken lanterns were reported by the salt warehouse for the weekly report.",
    "An old lighthouse delayed the morning cargo manifest despite the heavy rain.",
    "The crew measured the eastern channel buoy while the tide gauge logged the north jetty.",
    "A cracked fender was repaired by the night ferry before the storm warning.",
    "The north jetty reported a fog bell at noon for the weekly report.",
]


def held_out_loss(folder, adapter=None):
    import mlx.core as mx
    from mlx_lm.utils import load

    model, tokenizer = load(folder, adapter_path=adapter) if adapter else load(folder)
    total, count = 0.0, 0
    for text in HELD:
        ids = tokenizer.encode(text) + [tokenizer.eos_token_id]
        x = mx.array([ids])
        logits = model(x[:, :-1]).astype(mx.float32)
        nll = mx.logsumexp(logits, axis=-1) - mx.take_along_axis(logits, x[:, 1:, None], axis=-1).squeeze(-1)
        total += float(nll.sum().item())
        count += len(ids) - 1
        mx.clear_cache()
    return total / count


def quantized_copy(source, target, seed, noise=0.01):
    """A 4-bit conversion of a noise-perturbed copy of the source model (a stand-in for a fine-tune)."""
    import mlx.core as mx
    from mlx_lm.utils import load, quantize_model, save
    from mlx.utils import tree_flatten, tree_unflatten

    model, tokenizer, config = load(source, return_config=True)
    key = mx.random.key(seed)
    shifted = []
    for index, (name, value) in enumerate(tree_flatten(model.parameters())):
        if value.ndim == 2 and value.dtype in (mx.float16, mx.float32, mx.bfloat16):
            flat = value.astype(mx.float32)
            deviation = mx.sqrt(mx.mean(flat * flat))
            noise_values = mx.random.normal(flat.shape, key=mx.random.split(key, index + 2)[1]) * (deviation * noise)
            shifted.append((name, (flat + noise_values).astype(value.dtype)))
        else:
            shifted.append((name, value))
    model.update(tree_unflatten(shifted))
    mx.eval(model.parameters())
    quantized, quantized_config = quantize_model(model, config, 64, 4)
    save(Path(target), source, quantized, tokenizer, quantized_config)
    return target


def generate(folder):
    from mlx_lm import generate, load

    try:
        model, tokenizer = load(folder)
        prompt = tokenizer.apply_chat_template([{"role": "user", "content": "What is the capital of France? Answer in one sentence."}],
                                               add_generation_prompt=True, enable_thinking=False)
        return generate(model, tokenizer, prompt=prompt, max_tokens=20)
    except Exception as error:
        return "generation failed: %s: %s" % (type(error).__name__, str(error)[:200])


def dtype_scan(folder):
    dtypes = {}
    for file in Path(folder).glob("*.safetensors"):
        with open(file, "rb") as handle:
            (size,) = struct.unpack("<Q", handle.read(8))
            header = json.loads(handle.read(size))
        for name, entry in header.items():
            if name != "__metadata__":
                dtypes[entry["dtype"]] = dtypes.get(entry["dtype"], 0) + 1
    return dtypes


def main(out_path, scratch):
    import orvlet_merge as plain_merge
    import orvlet_quant_merge as quant_merge
    from mlx_lm.utils import dequantize_model, load, quantize_model, save

    source = __import__("os").environ["ORVLET_ROW2787_MODEL"]
    scratch = Path(scratch)
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    report = {"model": source, "scratch": str(scratch), "heldOutRows": len(HELD)}
    started = time.time()
    parent_a = str(quantized_copy(source, scratch / "parent-a", 1))
    parent_b = str(quantized_copy(source, scratch / "parent-b", 2))
    report["parentBuildSeconds"] = round(time.time() - started, 1)
    report["parents"] = {name: {"dtypes": dtype_scan(folder), "loss": held_out_loss(folder)} for name, folder in (("a", parent_a), ("b", parent_b))}
    report["baseUntunedLoss"] = held_out_loss(source)

    started = time.time()
    merged = str(scratch / "merged-grouped")
    summary = quant_merge.merge([parent_a, parent_b], merged, "linear")
    report["groupedMerge"] = {
        "seconds": round(time.time() - started, 1), "report": {key: summary[key] for key in
        ("quantization", "chunkRows", "quantizedGroupsMerged", "chunksMerged", "tensorCount", "peakRssMiBAtStart", "peakRssMiBAtEnd")},
        "dtypes": dtype_scan(merged),
    }
    report["groupedMerge"]["loss"] = held_out_loss(merged)
    report["groupedMerge"]["sample"] = generate(merged)

    # Naive baseline: a full 16-bit round trip on disk, then mlx-lm's own quantizer.
    started = time.time()
    a_dir, b_dir = str(scratch / "parent-a-bf16"), str(scratch / "parent-b-bf16")
    for folder, target in ((parent_a, a_dir), (parent_b, b_dir)):
        model, tokenizer, config = load(folder, return_config=True)
        model = dequantize_model(model)
        config.pop("quantization", None)
        config.pop("quantization_config", None)
        save(Path(target), folder, model, tokenizer, config, donate_model=False)
    naive_dir = str(scratch / "merged-naive")
    plain_merge.merge([a_dir, b_dir], naive_dir, "linear")
    model, tokenizer, config = load(naive_dir, return_config=True)
    quantized, quantized_config = quantize_model(model, config, 64, 4)
    del model
    naive_quantized = str(scratch / "merged-naive-4bit")
    save(Path(naive_quantized), naive_dir, quantized, tokenizer, quantized_config)
    report["naiveSixteenBitRoundTrip"] = {
        "seconds": round(time.time() - started, 1), "loss": held_out_loss(naive_quantized),
        "sixteenBitBytesWritten": sum(path.stat().st_size for folder in (a_dir, b_dir, naive_dir) for path in Path(folder).glob("*.safetensors")),
        "dtypes": dtype_scan(naive_quantized),
    }
    report["groupedMerge"]["sixteenBitBytesWritten"] = 0
    report["peakRssMiB"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**20)
    report["physicalMemoryMiB"] = round(os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") / 2**20)
    report["checks"] = {
        "withinMemoryLimit": report["peakRssMiB"] < 0.75 * report["physicalMemoryMiB"],
        "mergedStaysQuantized": set(report["groupedMerge"]["dtypes"]) <= {"U32", "F16", "BF16"},
        "groupedCloserToParentsThanNaive": abs(report["groupedMerge"]["loss"] - (report["parents"]["a"]["loss"] + report["parents"]["b"]["loss"]) / 2)
        <= abs(report["naiveSixteenBitRoundTrip"]["loss"] - (report["parents"]["a"]["loss"] + report["parents"]["b"]["loss"]) / 2),
    }
    Path(out_path).write_text(json.dumps(report, indent=2))
    print(json.dumps({key: report[key] for key in ("parents", "baseUntunedLoss", "peakRssMiB", "checks")}, default=str), flush=True)
    print(json.dumps({"grouped": report["groupedMerge"]["loss"], "naive": report["naiveSixteenBitRoundTrip"]["loss"]}), flush=True)
    return 0 if report["checks"]["mergedStaysQuantized"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
