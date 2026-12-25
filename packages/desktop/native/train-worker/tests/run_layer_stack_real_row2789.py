# SPDX-License-Identifier: Apache-2.0
"""Row 2789 real run: stack Qwen3-0.6B layers 0-20 + 8-28 into 40 layers, load and answer, heal with a short LoRA.

  ORVLET_ROW2789_MODEL=<mlx bf16 folder> python3 run_layer_stack_real_row2789.py <out.json> <scratch dir>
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
import mlx.nn as nn
import mlx.optimizers as optim
from mlx.utils import tree_flatten
from mlx_lm.tuner.utils import linear_to_lora_layers
from mlx_lm import generate, load

import orvlet_layer_stack as ls

RECIPE = [[0, 20], [8, 28]]
ITERS = 40
FACTS = [("France", "Paris"), ("Japan", "Tokyo"), ("Italy", "Rome"), ("Spain", "Madrid"), ("Egypt", "Cairo"), ("Kenya", "Nairobi"),
         ("Peru", "Lima"), ("Chile", "Santiago"), ("Norway", "Oslo"), ("Greece", "Athens"), ("Canada", "Ottawa"), ("Cuba", "Havana"),
         ("Austria", "Vienna"), ("Poland", "Warsaw"), ("Ghana", "Accra"), ("Nepal", "Kathmandu"), ("India", "New Delhi"), ("China", "Beijing"),
         ("Russia", "Moscow"), ("Turkey", "Ankara"), ("Sweden", "Stockholm"), ("Ireland", "Dublin"), ("Portugal", "Lisbon"), ("Hungary", "Budapest")]
HELD_OUT = [("Finland", "Helsinki"), ("Argentina", "Buenos Aires"), ("Thailand", "Bangkok"), ("Morocco", "Rabat"),
            ("Denmark", "Copenhagen"), ("Iraq", "Baghdad"), ("Kenya", "Nairobi"), ("Belgium", "Brussels")]


def text(country, capital):
    return "Q: What is the capital of %s?\nA: The capital of %s is %s." % (country, country, capital)


def write_dataset(folder):
    folder.mkdir(parents=True)
    for name, rows in (("train", FACTS), ("valid", HELD_OUT), ("test", HELD_OUT)):
        (folder / (name + ".jsonl")).write_text("\n".join(json.dumps({"text": text(*r)}) for r in rows) + "\n")


def held_out_loss(model, tokenizer):
    total, count = 0.0, 0
    for row in HELD_OUT:
        ids = mx.array([tokenizer.encode(text(*row))])
        logits = model(ids[:, :-1])
        loss = nn.losses.cross_entropy(logits, ids[:, 1:], reduction="sum")
        mx.eval(loss)
        total += loss.item()
        count += ids.shape[1] - 1
    return total / count


def answer(model, tokenizer):
    prompt = tokenizer.apply_chat_template([{"role": "user", "content": "What is the capital of France? Answer in one sentence."}],
                                           add_generation_prompt=True, enable_thinking=False)
    return generate(model, tokenizer, prompt=prompt, max_tokens=24)


def completion(model, tokenizer):
    return generate(model, tokenizer, prompt="Q: What is the capital of Germany?\nA:", max_tokens=12)


def snapshot(folder, adapter=None):
    model, tokenizer = load(folder, adapter_path=adapter)
    return {"heldOutLoss": round(held_out_loss(model, tokenizer), 4), "chatAnswer": answer(model, tokenizer),
            "completion": completion(model, tokenizer)}


def heal(folder, adapter):
    """A short in-process LoRA (the mlx_lm CLI needs Open MPI, which this machine lacks): last 8 layers, rank 8."""
    model, tokenizer = load(folder)
    model.freeze()
    config = {"rank": 8, "scale": 20.0, "dropout": 0.0}
    linear_to_lora_layers(model, 8, config)
    train = [mx.array(tokenizer.encode(text(*r))) for r in FACTS]

    def loss_fn(m, batch, mask):
        logits = m(batch[:, :-1])
        ce = nn.losses.cross_entropy(logits, batch[:, 1:]) * mask
        return ce.astype(mx.float32).sum() / mask.sum()

    optimizer = optim.Adam(learning_rate=2e-4)
    grad = nn.value_and_grad(model, loss_fn)
    losses = []
    for step in range(ITERS):
        rows = [train[(2 * step + k) % len(train)] for k in range(2)]
        width = max(len(r) for r in rows)
        batch = mx.stack([mx.pad(r, (0, width - len(r))) for r in rows])
        mask = mx.stack([mx.pad(mx.ones(len(r) - 1), (0, width - len(r))) for r in rows])
        value, grads = grad(model, batch, mask)
        optimizer.update(model, grads)
        mx.eval(model.parameters(), optimizer.state, value)
        losses.append(round(value.item(), 4))
    adapter.mkdir(parents=True)
    mx.save_safetensors(str(adapter / "adapters.safetensors"), dict(tree_flatten(model.trainable_parameters())))
    (adapter / "adapter_config.json").write_text(json.dumps({"fine_tune_type": "lora", "num_layers": 8, "lora_parameters": config}))
    return {"iters": ITERS, "rank": 8, "layers": 8, "learningRate": 2e-4, "firstTrainLoss": losses[0], "lastTrainLoss": losses[-1],
            "trainLossCurve": losses}


def main(out_path, scratch):
    source = os.environ["ORVLET_ROW2789_MODEL"]
    scratch = Path(scratch)
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    report = {"model": source, "recipe": RECIPE, "plan": ls.plan(source, RECIPE)}
    print("plan", json.dumps({k: report["plan"][k] for k in ("layersBefore", "layersAfter", "parameterGrowthRatio", "weightByteGrowth")}), flush=True)
    report["source"] = snapshot(source)
    started = time.time()
    built = str(scratch / "stacked")
    summary = ls.build(source, RECIPE, built)
    report["buildSeconds"] = round(time.time() - started, 1)
    report["builtSizeBytes"] = (Path(built) / "model.safetensors").stat().st_size
    report["builtLayers"] = json.loads((Path(built) / "config.json").read_text())["num_hidden_layers"]
    report["planMatchesBuild"] = summary == report["plan"]
    report["stackedBeforeHeal"] = snapshot(built)
    print("before heal", report["stackedBeforeHeal"], flush=True)
    data = scratch / "data"
    write_dataset(data)
    adapter = scratch / "adapter"
    started = time.time()
    report["lora"] = heal(built, adapter)
    report["lora"]["seconds"] = round(time.time() - started, 1)
    report["stackedAfterHeal"] = snapshot(built, str(adapter))
    report["healedLossLower"] = report["stackedAfterHeal"]["heldOutLoss"] < report["stackedBeforeHeal"]["heldOutLoss"]
    report["peakRssMiB"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**20)
    Path(out_path).write_text(json.dumps(report, indent=2))
    shutil.rmtree(scratch, ignore_errors=True)
    print("after heal", report["stackedAfterHeal"], "lower:", report["healedLossLower"], flush=True)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
