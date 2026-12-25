# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""One-click Optimize measurement (v830, specs/one-click-optimize-v830.md).

Every model in `targets` is loaded in turn and given the same benchmark rows (the scorer of orvlet_benchmark) and the
same three fixed prompts for a greedy decode-speed reading, so the numbers are comparable. Offline; nothing is written.
"""
import json
import time
from pathlib import Path

import orvlet_benchmark as benchmark

PROMPTS = (
    "Explain in three sentences how a bicycle gear system works.",
    "Write a short story about a lighthouse keeper who finds a message in a bottle.",
    "List ten practical tips for keeping a houseplant alive through winter.",
)


def _folder_bytes(path):
    return sum(item.stat().st_size for item in Path(path).rglob("*") if item.is_file())


def _decode_speed(model, tokenizer, tokens):
    """Decode and prefill rates on the same fixed prompts; prompt 0 only warms the kernels."""
    from mlx_lm import stream_generate

    rates, prefill, peak = [], [], 0
    for index, prompt in enumerate(PROMPTS):
        text = tokenizer.apply_chat_template([{"role": "user", "content": prompt}], tokenize=False, add_generation_prompt=True) if getattr(tokenizer, "chat_template", None) else prompt
        last = None
        for response in stream_generate(model, tokenizer, text, max_tokens=tokens):
            last = response
        if index == 0 or last is None:
            continue  # the first prompt warms the kernels and is not timed
        rates.append(float(last.generation_tps))
        prompt_tps = float(getattr(last, "prompt_tps", 0) or 0)
        if prompt_tps > 0:
            prefill.append(prompt_tps)
        peak = max(peak, int(getattr(last, "peak_memory", 0) * 1e9))
    return sum(rates) / max(1, len(rates)), (sum(prefill) / len(prefill) if prefill else 0.0), peak


def run(config_path, emit):
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    name = config["benchmark"]
    if name not in benchmark.BENCHMARKS:
        raise ValueError("Unknown benchmark %s." % name)
    rows = [json.loads(line) for line in Path(config["rowsPath"]).read_text(encoding="utf-8").splitlines() if line.strip()][: int(config.get("limit", 40))]
    from mlx_lm import load
    import mlx.core as mx

    results = []
    for target in config["targets"]:
        model, tokenizer = load(target["modelPath"])
        started = time.monotonic()
        if name == "hellaswag":
            correct = benchmark._score_hellaswag(model, tokenizer, rows)
        elif name == "mmlu":
            correct = benchmark._score_mmlu(model, tokenizer, rows)
        else:
            correct = benchmark._score_gsm8k(model, tokenizer, rows, int(config.get("maxTokens", 160)))
        scored = time.monotonic() - started
        tokens_per_second, prefill_per_second, peak = _decode_speed(model, tokenizer, int(config.get("decodeTokens", 96)))
        results.append({
            "variant": target["variant"], "correct": correct, "total": len(rows), "tokensPerSecond": round(tokens_per_second, 3),
            "prefillTokensPerSecond": round(prefill_per_second, 3),
            "peakMemoryBytes": peak, "folderBytes": _folder_bytes(target["modelPath"]), "scoreSeconds": round(scored, 3),
        })
        del model
        mx.clear_cache()
    emit("optimize", result={"benchmark": name, "rows": len(rows), "results": results})
