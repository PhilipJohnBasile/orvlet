# SPDX-License-Identifier: Apache-2.0
"""Row 2794 real run: every preference objective trains a real local MLX model on six pairs (run through lane.sh gpu).

  ORVLET_ROW2794_MODEL=<mlx folder> python3 run_preference_objectives_real_row2794.py <out.json>
"""
import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import mlx.core as mx
import mlx.nn as nn
import mlx.optimizers as optim
from mlx_lm.tuner.utils import linear_to_lora_layers
from mlx_lm.utils import load

import orvlet_dpo as dpo
import orvlet_preference_objectives as po

PAIRS = [
    ("What is the capital of France?", "The capital of France is Paris.", "I think it might be Lyon, not sure."),
    ("Name a primary color.", "Red is a primary color.", "Maybe purple, or something."),
    ("What is 2 plus 2?", "2 plus 2 equals 4.", "It is probably 5."),
    ("Which planet is known as the red planet?", "Mars is the red planet.", "Venus, I believe."),
    ("How many days are in a week?", "There are seven days in a week.", "About ten."),
    ("What do bees make?", "Bees make honey.", "Bees make milk."),
]


def main(out):
    folder = os.environ["ORVLET_ROW2794_MODEL"]
    report = {"model": folder, "objectives": {}}
    for name in po.OBJECTIVES:
        model, tokenizer = load(folder)
        directory = tempfile.mkdtemp(prefix="row2794-")
        for split in ("train", "valid"):
            Path(directory, split + ".jsonl").write_text(
                "\n".join(json.dumps({"prompt": p, "chosen": c, "rejected": r}) for p, c, r in PAIRS) + "\n")
        train_set, _valid, _a, _b = dpo.prepare_dataset(directory, tokenizer, model, 256)
        model.freeze()
        linear_to_lora_layers(model, 4, {"rank": 8, "scale": 20.0, "dropout": 0.0})
        tokens, metadata = dpo._pair_batch(train_set)
        first = float(dpo.preference_loss(model, tokens, metadata, 0.2, name)[0].item())
        optimizer = optim.Adam(learning_rate=2e-4)
        grad = nn.value_and_grad(model, lambda m: dpo.preference_loss(m, tokens, metadata, 0.2, name)[0])
        for _ in range(25):
            value, grads = grad(model)
            optimizer.update(model, grads)
            mx.eval(model.parameters(), optimizer.state, value)
        last = float(dpo.preference_loss(model, tokens, metadata, 0.2, name)[0].item())
        report["objectives"][name] = {"first": first, "last": last, "lowered": last < first}
        print(name, first, "->", last, flush=True)
        del model
    report["allLowered"] = all(v["lowered"] for v in report["objectives"].values())
    Path(out).write_text(json.dumps(report, indent=2))
    return 0 if report["allLowered"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
