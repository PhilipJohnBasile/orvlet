# SPDX-License-Identifier: Apache-2.0
"""Row 2793 real run: rank Qwen3-0.6B layers by loss on a project fixture, remove 4, build, measure, heal.

  ORVLET_ROW2793_MODEL=<mlx bf16 folder> python3 run_layer_prune_real_row2793.py <out.json> <scratch dir>
"""
import json
import os
import resource
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from mlx_lm.utils import load

import orvlet_layer_prune as lp
import orvlet_layer_stack as ls

REMOVE = 4
DATA = Path(__file__).resolve().parent / "fixtures_row2793" / "project_specs.jsonl"
HEAL = {"iters": 80, "rank": 8, "layers": 8, "lr": 5e-5}


def main(out_path, scratch):
    source = os.environ["ORVLET_ROW2793_MODEL"]
    scratch = Path(scratch)
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    model, tokenizer = load(source)
    count = len(lp.inner(model).layers)
    common = dict(model=model, tokenizer=tokenizer, model_dir=source, data=DATA, target_layers=count - REMOVE, keep_first=1, keep_last=1,
                  max_length=96, heldout_fraction=0.25, heal_iters=0, heal_rank=HEAL["rank"], heal_layers=HEAL["layers"],
                  heal_lr=HEAL["lr"], ls=ls)
    report = {"model": source, "dataset": str(DATA), "removed": REMOVE, "keepFirst": 1, "keepLast": 1, "modes": {}}
    started = time.time()
    for mode in lp.MODES:
        r = lp.prune_loaded(out_dir=None, mode=mode, rank_only=True, **common)
        report["modes"][mode] = {k: r[k] for k in ("removedLayers", "predicted", "measured", "predictionError")}
        print(mode, json.dumps(report["modes"][mode]), flush=True)
    report["rankSeconds"] = round(time.time() - started, 1)
    best = min(lp.MODES, key=lambda m: report["modes"][m]["measured"]["rankingLossChange"])
    report["chosenMode"] = best
    common["heal_iters"] = HEAL["iters"]
    started = time.time()
    full = lp.prune_loaded(out_dir=str(scratch / "pruned"), mode=best, rank_only=False, **common)
    report["buildAndHealSeconds"] = round(time.time() - started, 1)
    report["result"] = {k: v for k, v in full.items() if k != "ranking"}
    report["ranking"] = full["ranking"]
    report["builtSizeBytes"] = (scratch / "pruned" / "model.safetensors").stat().st_size
    report["sourceSizeBytes"] = (Path(source) / "model.safetensors").stat().st_size
    report["peakRssMiB"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**20)
    pruned, tok = load(str(scratch / "pruned"), adapter_path=str(scratch / "pruned" / "healing_adapter"))
    from mlx_lm import generate
    prompt = tok.apply_chat_template([{"role": "user", "content": "What is the capital of France? Answer in one sentence."}],
                                     add_generation_prompt=True, enable_thinking=False)
    report["prunedHealedAnswer"] = generate(pruned, tok, prompt=prompt, max_tokens=24)
    Path(out_path).write_text(json.dumps(report, indent=2))
    shutil.rmtree(scratch, ignore_errors=True)
    h = full["healing"]
    print("heldout base %.4f cut %.4f healed %.4f restored %s" % (full["baseline"]["heldOutLoss"], full["builtCheckpoint"]["heldOutLoss"],
                                                                h["heldOutLoss"], h["fractionRestored"]), flush=True)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
