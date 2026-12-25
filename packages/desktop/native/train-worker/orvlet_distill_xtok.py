# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Cross-tokenizer distillation (specs/model-studio-xtok-row2820.md).

A teacher and a student with different tokenizers see the same prompts and reference completions, each tokenized by its
own tokenizer. The aligned objective is Universal Logit Distillation (Boizard et al., 2024): at each completion position
(aligned by index, over the shorter of the two completions) the L1 distance between the teacher's and the student's
*sorted* next-token probability vectors, which does not need the vocabularies to match. Each vector is its top-K
probabilities plus the remaining mass, K = 1024. A small hard-label cross-entropy term keeps the student on the reference.
The run is compared on the same data and hyperparameters with sequence distillation (the student learns the teacher's own
greedy completions with cross-entropy) and with the untrained student, on held-out reference negative log-likelihood and
exact match. Offline, local weights only. Implemented from the published formulation.
"""
import json
import random
import re
import time
from pathlib import Path

import orvlet_distillation_v153 as base

TOP_K = 1024


def _norm(text):
    return re.sub(r"\s+", " ", text.strip().split("\n")[0].strip().lower()).strip(" .!?\"'")


def _sorted_top(logits):
    import mlx.core as mx

    probs = mx.softmax(logits.astype(mx.float32), axis=-1)
    top = mx.sort(mx.topk(probs, TOP_K, axis=-1), axis=-1)[..., ::-1]
    rest = 1.0 - mx.sum(top, axis=-1, keepdims=True)
    return mx.concatenate([top, mx.maximum(rest, 0.0)], axis=-1)


def _positions(ids, head):
    return range(max(head - 1, 0), len(ids) - 1)


def uld_loss(student_logits, teacher_sorted, s_head, s_len):
    """Mean over aligned completion positions of the L1 distance between sorted (top-K + rest) probability vectors."""
    import mlx.core as mx

    n = min(teacher_sorted.shape[0], s_len - s_head)
    s = _sorted_top(student_logits[0, s_head - 1 : s_head - 1 + n])
    return mx.sum(mx.abs(s - teacher_sorted[:n]), axis=-1).mean()


def _evaluate(model, tokenizer, rows, max_length, max_new):
    import mlx.core as mx

    total, count, exact = 0.0, 0, 0
    for row in rows:
        ids, head = base.example_tokens(tokenizer, row["prompt"], row["completion"], max_length)
        inputs, targets, mask = base.batch_arrays([(ids, head)])
        loss, c = base.masked_cross_entropy(model(inputs), targets, mask)
        mx.eval(loss)
        total += float(loss.item()) * float(c.item())
        count += float(c.item())
        exact += 1 if _norm(base.greedy(model, tokenizer, row["prompt"], max_new)).startswith(_norm(row["completion"])) and _norm(row["completion"]) else 0
    return {"referenceNll": total / max(1.0, count), "exactMatch": exact / max(1, len(rows)), "rows": len(rows)}


def _train(student_path, tokenizer_fn, make_loss, rows, hp, directory, label, emit):
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten
    from mlx_lm.tuner.utils import linear_to_lora_layers
    from mlx_lm.utils import load

    mx.random.seed(hp["seed"])
    model, tokenizer = load(student_path)
    model.freeze()
    linear_to_lora_layers(model, hp["numLayers"], {"rank": hp["rank"], "scale": hp["scale"], "dropout": 0.0})
    optimizer = optim.Adam(learning_rate=hp["learningRate"])
    order = list(range(len(rows)))
    rng = random.Random(hp["seed"])
    cursor = len(order)
    losses = []
    started = time.monotonic()

    def loss_fn(m, index):
        return make_loss(m, tokenizer, index)

    step = nn.value_and_grad(model, loss_fn)
    for iteration in range(1, hp["iterations"] + 1):
        if cursor >= len(order):
            rng.shuffle(order)
            cursor = 0
        index = order[cursor]
        cursor += 1
        loss, grads = step(model, index)
        optimizer.update(model, grads)
        mx.eval(model.parameters(), optimizer.state, loss)
        losses.append(float(loss.item()))
        if iteration % 10 == 0:
            emit("distillXtokProgress", arm=label, iteration=iteration, loss=losses[-1])
    seconds = time.monotonic() - started
    base.save_lora(model, directory, {"rank": hp["rank"], "scale": hp["scale"], "numLayers": hp["numLayers"]})
    return model, tokenizer, {"trainSeconds": round(seconds, 2), "firstLoss": losses[0], "lastLoss": losses[-1], "iterations": hp["iterations"]}


def run(config_path, emit):
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    from mlx_lm.utils import load

    train_rows = base.read_completions(config["trainPath"])
    held_rows = base.read_completions(config["heldOutPath"])
    leaked = base.leakage(train_rows, held_rows)
    if leaked:
        raise ValueError("%d held-out prompt(s) also appear in the training data." % len(leaked))
    hp = config["hyperparameters"]
    max_length = int(hp["maxSequenceLength"])
    out = Path(config["outDirectory"])
    teacher, teacher_tok = load(config["teacherPath"])
    teacher.freeze()
    _, student_tok0 = load(config["studentPath"])
    if base.tokenizer_fingerprint(config["teacherPath"]) == base.tokenizer_fingerprint(config["studentPath"]):
        raise ValueError("These models share one tokenizer; use the standard distillation for that case. Cross-tokenizer distillation is for different tokenizers.")
    import mlx.core as mx

    # Teacher side: sorted probabilities at each completion position of the reference, and its own greedy completions.
    teacher_sorted = []
    for row in train_rows:
        ids, head = base.example_tokens(teacher_tok, row["prompt"], row["completion"], max_length)
        logits = teacher(mx.array([ids[:-1]]))[0, max(head - 1, 0):]
        teacher_sorted.append(_sorted_top(logits))
        mx.eval(teacher_sorted[-1])
    teacher_completions = [base.greedy(teacher, teacher_tok, row["prompt"], int(hp.get("maxNewTokens", 16))).strip() for row in train_rows]
    teacher_metrics = _evaluate(teacher, teacher_tok, held_rows, max_length, int(hp.get("maxNewTokens", 16)))
    del teacher

    hard = float(hp.get("hardLabelWeight", 0.1))

    def aligned_loss(model, tokenizer, index):
        row = train_rows[index]
        ids, head = base.example_tokens(tokenizer, row["prompt"], row["completion"], max_length)
        inputs, targets, mask = base.batch_arrays([(ids, head)])
        logits = model(inputs)
        value = uld_loss(logits, teacher_sorted[index], head, len(ids))
        return value + hard * base.masked_cross_entropy(logits, targets, mask)[0]

    def sequence_loss(model, tokenizer, index):
        row = train_rows[index]
        ids, head = base.example_tokens(tokenizer, row["prompt"], teacher_completions[index], max_length)
        inputs, targets, mask = base.batch_arrays([(ids, head)])
        return base.masked_cross_entropy(model(inputs), targets, mask)[0]

    student0, tok0 = load(config["studentPath"])
    base_metrics = _evaluate(student0, tok0, held_rows, max_length, int(hp.get("maxNewTokens", 16)))
    del student0
    arms = {"base": {**base_metrics, "label": "untrained student"}}
    for label, make in (("aligned", aligned_loss), ("sequence", sequence_loss)):
        model, tok, summary = _train(config["studentPath"], None, make, train_rows, hp, str(out / label), label, emit)
        arms[label] = {**_evaluate(model, tok, held_rows, max_length, int(hp.get("maxNewTokens", 16))), **summary, "label": "universal-logit aligned loss" if label == "aligned" else "sequence distillation on teacher completions"}
        del model
    emit("distillXtok", result={"teacher": {**teacher_metrics, "label": "teacher"}, "arms": arms, "teacherTokenizer": base.tokenizer_fingerprint(config["teacherPath"])[:12], "studentTokenizer": base.tokenizer_fingerprint(config["studentPath"])[:12], "trainRows": len(train_rows), "heldOutRows": len(held_rows), "alignment": "universal-logit-sorted-probabilities-top-%d" % TOP_K, "adapters": {"aligned": str(out / "aligned"), "sequence": str(out / "sequence")}})
