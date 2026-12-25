# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Row 2197: 4-bit recovery by offline distillation on a coreset (specs/orvlet-engine-distillation-coreset-row-2197.md).

Subcommands (python3 orvlet_quant_recovery_row2197.py <cmd> <config.json>):

- ``sample``: the 16-bit teacher samples one completion per prompt and writes pre-sampled JSONL rows
  ``{id, prompt, completion, source, difficulty}`` (the offline responses a coreset is chosen from).
- ``recover``: quantizes the teacher to 4 bits (the student), then runs two recoveries on the same
  coreset with the same optimizer, batch and learning rate and measures both on held-out rows:
    * ``distill``: the student keeps its integer weights frozen and trains its group scales/biases and
      norms against the teacher's full-vocabulary logits (``T^2 * KL(teacher || student)``) on the
      coreset's pre-sampled responses;
    * ``qat``: the baseline trains the 16-bit weights through a straight-through fake quantizer
      (orvlet_qat.py) with hard-label cross-entropy on the same responses, and is quantized for each
      measurement.
  The held-out score is next-token top-1 accuracy (percent) over the held-out responses' tokens.
  The report records, per method, the score at every evaluation step and the first step whose score
  is within ``tolerancePoints`` of the teacher; the gate (adjudicate) compares them.
No network: local paths only.
"""
import copy
import hashlib
import json
import os
import random
import sys
import time

os.environ.setdefault("HF_HUB_OFFLINE", "1")

import mlx.core as mx
import mlx.nn as nn
import mlx.optimizers as optim
from mlx.utils import tree_flatten, tree_map
from mlx_lm import generate, load
from mlx_lm.sample_utils import make_sampler

from orvlet_qat import apply_qat


def sha256_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def read_jsonl(path):
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def sample(config):
    model, tokenizer = load(config["teacher"])
    sampler = make_sampler(temp=float(config.get("temperature", 0.7)), top_p=0.95)
    rows = read_jsonl(config["prompts"])
    out = []
    for index, row in enumerate(rows):
        text = generate(model, tokenizer, prompt=row["prompt"], max_tokens=int(config.get("maxTokens", 48)), sampler=sampler)
        out.append({"id": row["id"], "prompt": row["prompt"], "completion": text, "source": row.get("source", "default"),
                    "difficulty": row.get("difficulty", 0.5)})
        if index % 25 == 0:
            print("sampled", index, flush=True)
    with open(config["out"], "w", encoding="utf-8") as handle:
        for row in out:
            handle.write(json.dumps(row) + "\n")
    print(json.dumps({"event": "sampled", "rows": len(out)}))


def encode(tokenizer, rows, max_len):
    """(tokens, prompt_length) per row; loss and score cover completion tokens only."""
    encoded = []
    for row in rows:
        prompt = tokenizer.encode(row["prompt"])
        completion = tokenizer.encode(row["completion"])
        tokens = (prompt + completion)[:max_len]
        if len(tokens) > len(prompt) + 1:
            encoded.append((tokens, len(prompt)))
    return encoded


def batch_of(items, pad_id=0):
    longest = max(len(tokens) for tokens, _ in items)
    ids = mx.array([tokens + [pad_id] * (longest - len(tokens)) for tokens, _ in items])
    mask = mx.array([[1.0 if (prompt_len <= position + 1 < len(tokens)) else 0.0 for position in range(longest - 1)]
                     for tokens, prompt_len in items])
    return ids, mask


def held_out_score(model, items, batch_size=8):
    """Top-1 next-token accuracy in percent over every completion token."""
    model.eval()
    hit, total = 0.0, 0.0
    for start in range(0, len(items), batch_size):
        ids, mask = batch_of(items[start:start + batch_size])
        logits = model(ids[:, :-1])
        correct = (mx.argmax(logits, axis=-1) == ids[:, 1:]).astype(mx.float32)
        hit += float((correct * mask).sum().item())
        total += float(mask.sum().item())
    return 100.0 * hit / max(total, 1.0)


def quantized_copy(model, bits, group_size):
    student = copy.deepcopy(model)
    nn.quantize(student, group_size=group_size, bits=bits)
    mx.eval(student.parameters())
    return student


def kl_loss(student, teacher_logits, ids, mask, temperature):
    logits = student(ids[:, :-1]).astype(mx.float32) / temperature
    teacher = teacher_logits.astype(mx.float32) / temperature
    teacher_lp = teacher - mx.logsumexp(teacher, axis=-1, keepdims=True)
    student_lp = logits - mx.logsumexp(logits, axis=-1, keepdims=True)
    per_token = (mx.exp(teacher_lp) * (teacher_lp - student_lp)).sum(axis=-1)
    return (temperature ** 2) * (per_token * mask).sum() / mx.maximum(mask.sum(), 1.0)


def ce_loss(model, ids, mask):
    logits = model(ids[:, :-1]).astype(mx.float32)
    per_token = nn.losses.cross_entropy(logits, ids[:, 1:])
    return (per_token * mask).sum() / mx.maximum(mask.sum(), 1.0)


def train_loop(label, model, trainable_filter, loss_fn, train_items, args, evaluate, steps_log):
    """Runs up to args['maxSteps'] steps; stops once evaluate(step) is within the target. Returns the step reached or None."""
    optimizer = optim.AdamW(learning_rate=args["learningRate"], weight_decay=0.0, bias_correction=True)
    random.seed(args["seed"])
    model.freeze()
    trainable_filter(model)
    value_and_grad = nn.value_and_grad(model, loss_fn)
    reached = None
    for step in range(1, args["maxSteps"] + 1):
        items = random.sample(train_items, args["batchSize"])
        ids, mask = batch_of(items)
        model.train()  # training mode selects the differentiable gated-delta path (the Metal kernel has no gradient)
        loss, grads = value_and_grad(model, ids, mask)
        optimizer.update(model, grads)
        mx.eval(model.parameters(), optimizer.state, loss)
        if step % args["evalEvery"] == 0 or step == args["maxSteps"]:
            score = evaluate(step)
            steps_log.append({"step": step, "loss": float(loss.item()), "heldOutScore": score})
            print(json.dumps({"event": label, "step": step, "loss": round(float(loss.item()), 4), "score": round(score, 3)}), flush=True)
            if reached is None and score >= args["target"]:
                reached = step
                break
    return reached


def recover(config):
    bits, group = int(config.get("bits", 4)), int(config.get("groupSize", 64))
    tolerance = float(config.get("tolerancePoints", 1.0))
    teacher, tokenizer = load(config["teacher"])
    teacher.freeze()
    max_len = int(config.get("maxLength", 96))
    train = encode(tokenizer, read_jsonl(config["coreset"]), max_len)
    held = encode(tokenizer, read_jsonl(config["heldOut"]), max_len)
    teacher_score = held_out_score(teacher, held)
    base_student = quantized_copy(teacher, bits, group)
    start_score = held_out_score(base_student, held)
    args = {"learningRate": float(config.get("learningRate", 2e-5)), "batchSize": int(config.get("batchSize", 8)),
            "maxSteps": int(config.get("maxSteps", 200)), "evalEvery": int(config.get("evalEvery", 5)),
            "seed": int(config.get("seed", 7)), "target": teacher_score - tolerance}
    temperature = float(config.get("temperature", 1.0))
    report = {"format": "orvlet.quant-recovery-report", "bits": bits, "groupSize": group, "teacherScore": teacher_score,
              "quantizedStartScore": start_score, "target": args["target"], "tolerancePoints": tolerance,
              "heldOutRows": len(held), "coresetRows": len(train), "coresetDigest": config.get("coresetDigest") or sha256_text(open(config["coreset"]).read()),
              "heldOutDigest": sha256_text(open(config["heldOut"]).read()), "args": args}
    started = time.time()

    # Distillation recovery: frozen integer weights; scales, biases and norms learn from the teacher's logits.
    student = quantized_copy(teacher, bits, group)

    def distill_trainable(model):
        for name, module in model.named_modules():
            if isinstance(module, nn.QuantizedLinear):
                module.unfreeze(keys=["scales", "biases"], strict=False)
            elif "norm" in type(module).__name__.lower():
                module.unfreeze(strict=False)

    def distill_loss(model, ids, mask):
        teacher_logits = mx.stop_gradient(teacher(ids[:, :-1]))
        return kl_loss(model, teacher_logits, ids, mask, temperature)

    distill_log = []
    distill_steps = train_loop("distill", student, distill_trainable, distill_loss, train, args,
                               lambda step: held_out_score(student, held), distill_log)
    report["distill"] = {"method": "offline-logit-distillation-on-coreset", "stepsToTarget": distill_steps,
                         "curve": distill_log, "finalScore": distill_log[-1]["heldOutScore"] if distill_log else start_score,
                         "seconds": round(time.time() - started, 1)}

    # QAT baseline: same data, optimizer, batch size and learning rate; 16-bit weights behind a straight-through quantizer.
    started = time.time()
    qat_model, _ = load(config["teacher"])
    apply_qat(qat_model, qat_model.layers, bits, group)
    qat_log = []

    def qat_trainable(model):
        for layer in model.layers:
            layer.unfreeze(strict=False)

    def qat_evaluate(step):
        snapshot = quantized_copy(qat_model, bits, group)
        return held_out_score(snapshot, held)

    qat_steps = train_loop("qat", qat_model, qat_trainable, lambda model, ids, mask: ce_loss(model, ids, mask), train, args,
                           qat_evaluate, qat_log)
    report["qat"] = {"method": "straight-through-qat-ce", "stepsToTarget": qat_steps, "curve": qat_log,
                     "finalScore": qat_log[-1]["heldOutScore"] if qat_log else start_score, "seconds": round(time.time() - started, 1)}
    report["withinTolerance"] = distill_steps is not None
    report["fewerStepsThanQat"] = distill_steps is not None and (qat_steps is None or distill_steps < qat_steps)
    with open(config["out"], "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
    print(json.dumps({k: report[k] for k in ("teacherScore", "quantizedStartScore", "target", "withinTolerance", "fewerStepsThanQat")}))
    if config.get("exportDir"):
        export(student, tokenizer, config["exportDir"])


def export(student, tokenizer, directory):
    os.makedirs(directory, exist_ok=True)
    weights = dict(tree_flatten(student.parameters()))
    mx.save_safetensors(os.path.join(directory, "model.safetensors"), weights)


def main(argv):
    command, config_path = argv[1], argv[2]
    with open(config_path, encoding="utf-8") as handle:
        config = json.load(handle)
    {"sample": sample, "recover": recover}[command](config)


if __name__ == "__main__":
    main(sys.argv)
