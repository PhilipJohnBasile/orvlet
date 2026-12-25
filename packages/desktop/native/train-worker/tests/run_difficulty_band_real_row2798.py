# SPDX-License-Identifier: Apache-2.0
"""Row 2798 real run: band an arithmetic fixture by a real local model, then train hard-only vs full vs random control.

  ORVLET_ROW2798_MODEL=<mlx folder> python3 run_difficulty_band_real_row2798.py <out.json> [k] [steps]
Run through lane.sh gpu. The held-out score is greedy accuracy on problems that are never trained on.
"""
import json
import os
import random
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import mlx.core as mx
import mlx.nn as nn
import mlx.optimizers as optim
from mlx_lm import generate, load
from mlx_lm.tuner.utils import linear_to_lora_layers

import orvlet_difficulty_band as db

VERIFIER = [sys.executable, str(HERE / "arith_verifier_row2798.py")]


def make_problems(seed, count, prefix):
    rng = random.Random(seed)
    kinds = [("add2", lambda: (rng.randint(10, 99), rng.randint(10, 99), "+")), ("add3", lambda: (rng.randint(100, 999), rng.randint(100, 999), "+")),
             ("sub3", lambda: (rng.randint(500, 999), rng.randint(100, 499), "-")), ("mul2", lambda: (rng.randint(11, 40), rng.randint(11, 40), "*")),
             ("mul3", lambda: (rng.randint(100, 400), rng.randint(11, 60), "*"))]
    rows, seen = [], set()
    while len(rows) < count:
        kind, make = kinds[len(rows) % len(kinds)]
        a, b, op = make()
        if (a, b, op) in seen:
            continue
        seen.add((a, b, op))
        value = a + b if op == "+" else a - b if op == "-" else a * b
        rows.append({"id": f"{prefix}{len(rows):03d}", "kind": kind, "prompt": f"What is {a} {op} {b}? Answer with just the number.", "expected": value})
    return rows


def chat_text(tokenizer, prompt):
    messages = [{"role": "user", "content": prompt}]
    try:
        return tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=False, enable_thinking=False)
    except TypeError:
        return tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=False)


def held_out_accuracy(model, tokenizer, rows):
    correct = 0
    for row in rows:
        completion = generate(model, tokenizer, prompt=chat_text(tokenizer, row["prompt"]), max_tokens=24)
        correct += db.run_verifier(VERIFIER, {"id": row["id"], "prompt": row["prompt"], "completion": completion, "expected": row["expected"]}) == "pass"
    return correct / len(rows)


def train_lora(model, tokenizer, rows, steps, batch=8, lr=5e-5, seed=0):
    model.freeze()
    linear_to_lora_layers(model, 8, {"rank": 8, "scale": 20.0, "dropout": 0.0})
    # The chat template ends turns with <|im_end|>; training on a different eos id taught the model to emit a token that
    # generation does not stop on (attempt 1 collapsed to 0.0 held-out for that reason).
    end_id = tokenizer.convert_tokens_to_ids("<|im_end|>")
    if end_id is None or end_id < 0 or end_id == tokenizer.unk_token_id:
        end_id = tokenizer.eos_token_id
    examples = []
    for row in rows:
        prompt_ids = tokenizer.encode(chat_text(tokenizer, row["prompt"]))
        answer_ids = tokenizer.encode(row["target"].strip()) + [end_id]
        examples.append((prompt_ids + answer_ids, len(prompt_ids)))
    rng = random.Random(seed)
    optimizer = optim.Adam(learning_rate=lr)

    def loss_fn(m, tokens, mask):
        logits = m(tokens[:, :-1])
        ce = nn.losses.cross_entropy(logits, tokens[:, 1:], reduction="none")
        return (ce * mask).sum() / mask.sum()

    grad = nn.value_and_grad(model, loss_fn)
    order, losses = [], []
    for _ in range(steps):
        if len(order) < batch:
            fresh = list(range(len(examples)))
            rng.shuffle(fresh)
            order += fresh
        picked, order = order[:batch], order[batch:]
        width = max(len(examples[i][0]) for i in picked)
        tokens = [examples[i][0] + [0] * (width - len(examples[i][0])) for i in picked]
        mask = [[1.0 if (j + 1) >= examples[i][1] and (j + 1) < len(examples[i][0]) else 0.0 for j in range(width - 1)] for i in picked]
        value, grads = grad(model, mx.array(tokens), mx.array(mask))
        optimizer.update(model, grads)
        mx.eval(model.parameters(), optimizer.state, value)
        losses.append(float(value.item()))
    return losses


def main(out, k=4, steps=30):
    folder = os.environ["ORVLET_ROW2798_MODEL"]
    train_rows, held_rows = make_problems(1, 100, "t"), make_problems(2, 60, "h")
    held_prompts = {r["prompt"] for r in held_rows}
    train_rows = [r for r in train_rows if r["prompt"] not in held_prompts]
    generate_k, model, tokenizer = db.mlx_generator(folder, max_tokens=24, temperature=0.8, seed=0)
    scores = db.score_rows(train_rows, generate_k, VERIFIER, k, keep_passing=True)
    bands = db.band_scores(scores)
    baseline = held_out_accuracy(model, tokenizer, held_rows)
    print("scored", len(scores), "baseline held-out", baseline, flush=True)
    # Training targets are the model's own verified completions (keeps its answer format; bare-answer SFT on ~100 rows
    # memorised and wrecked held-out accuracy in attempts 1-2). Rows with no passing completion have no target.
    passing = {s["id"]: s["passingCompletion"] for s in scores}
    for r in train_rows:
        r["target"] = passing[r["id"]]
    trainable = [r for r in train_rows if r["target"]]
    hard = [r for r in trainable if bands[r["id"]] == "hard"]
    rng = random.Random(7)
    control = rng.sample(trainable, len(hard)) if hard else []
    variants = {"hard-band": hard, "full-set": trainable, "random-same-size-as-hard": control}
    result = {"model": folder, "k": k, "steps": steps, "trainRows": train_rows, "heldOutRows": len(held_rows), "scores": scores, "bands": bands,
              "baselineHeldOut": baseline, "hardWithoutTarget": sum(1 for r in train_rows if bands[r["id"]] == "hard" and not r["target"]), "variants": {}}
    for name, rows in variants.items():
        if not rows:
            continue
        m, tok = load(folder)
        losses = train_lora(m, tok, rows, steps)
        after = held_out_accuracy(m, tok, held_rows)
        sample = generate(m, tok, prompt=chat_text(tok, held_rows[0]["prompt"]), max_tokens=24)
        result["variants"][name] = {"trainSize": len(rows), "firstLoss": losses[0], "lastLoss": losses[-1], "heldOutAfter": after, "sampleCompletion": sample}
        print(name, len(rows), "loss", losses[0], "->", losses[-1], "held-out", baseline, "->", after, flush=True)
        del m
    Path(out).write_text(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 4, int(sys.argv[3]) if len(sys.argv) > 3 else 30))
