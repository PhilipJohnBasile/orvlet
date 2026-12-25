# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Policy-gradient LoRA updates for asynchronous RL (specs/model-studio-async-rl-row2821.md).

A long-lived worker: it loads the base model once, then each ``update`` line on stdin carries rollouts that the
Orvlet Engine generated (prompt, completion, reward, group). The update is one REINFORCE step with a group baseline,
``loss = -mean_i(advantage_i * mean_token_logp(completion_i | prompt_i))``, applied to the LoRA factors with Adam,
and the adapter is saved so the engine can serve it. Stdin: ``{"op":"update",...}`` / ``{"op":"stop"}``.
"""
import json
import sys
import time
from pathlib import Path


def _encode(tokenizer, prompt, completion, max_length):
    messages = [{"role": "user", "content": prompt}]
    prefix = tokenizer.apply_chat_template(messages, add_generation_prompt=True)
    if isinstance(prefix, str):
        prefix = tokenizer.encode(prefix)
    full = list(prefix) + list(tokenizer.encode(completion))
    full = full[:max_length]
    return full, min(len(prefix), len(full) - 1)


def run(config_path, emit):
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten
    from mlx_lm.tuner.utils import linear_to_lora_layers
    from mlx_lm.utils import load

    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    started = time.monotonic()
    mx.random.seed(int(config.get("seed", 3)))
    model, tokenizer = load(config["modelPath"])
    model.freeze()
    rank, scale = int(config["rank"]), float(config.get("scale", 20.0))
    num_layers = int(config.get("numLayers", 8))
    linear_to_lora_layers(model, num_layers, {"rank": rank, "scale": scale, "dropout": 0.0})
    optimizer = optim.Adam(learning_rate=float(config["learningRate"]))
    max_length = int(config.get("maxSequenceLength", 256))

    def loss_fn(model, tokens, offsets, lengths, advantages):
        logits = model(tokens[:, :-1])
        targets = tokens[:, 1:]
        ce = nn.losses.cross_entropy(logits, targets)
        steps = mx.arange(1, targets.shape[1] + 1)[None, :]
        mask = mx.logical_and(steps >= offsets[:, None], steps <= lengths[:, None] - 1)
        logp = -(ce * mask).sum(axis=1) / mx.maximum(mask.sum(axis=1), 1)
        return -(advantages * logp).mean()

    value_and_grad = nn.value_and_grad(model, loss_fn)
    emit("rlReady", loadSeconds=round(time.monotonic() - started, 2))
    step = 0
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        message = json.loads(raw)
        if message.get("op") == "stop":
            break
        if message.get("op") != "update":
            continue
        step += 1
        samples = message["samples"]
        begun = time.monotonic()
        rows = [(_encode(tokenizer, s["prompt"], s["completion"], max_length), float(s["advantage"])) for s in samples]
        rows = [(enc, adv) for enc, adv in rows if abs(adv) > 1e-9 and enc[0][enc[1]:]]
        if not rows:
            emit("rlUpdated", step=int(message["step"]), skipped=True, loss=None, seconds=round(time.monotonic() - begun, 2))
            continue
        width = max(len(enc[0]) for enc, _ in rows)
        pad = tokenizer.pad_token_id if getattr(tokenizer, "pad_token_id", None) is not None else 0
        tokens = mx.array([enc[0] + [pad] * (width - len(enc[0])) for enc, _ in rows])
        offsets = mx.array([enc[1] for enc, _ in rows])
        lengths = mx.array([len(enc[0]) for enc, _ in rows])
        advantages = mx.array([adv for _, adv in rows])
        loss, grads = value_and_grad(model, tokens, offsets, lengths, advantages)
        optimizer.update(model, grads)
        mx.eval(model.parameters(), optimizer.state, loss)
        directory = Path(message["outDirectory"])
        directory.mkdir(parents=True, exist_ok=True)
        weights = dict(tree_flatten(model.trainable_parameters()))
        temporary = directory / ".partial-adapters.safetensors"
        mx.save_safetensors(str(temporary), weights)
        temporary.replace(directory / "adapters.safetensors")
        (directory / "adapter_config.json").write_text(json.dumps({"fine_tune_type": "lora", "num_layers": num_layers, "lora_parameters": {"rank": rank, "scale": scale, "dropout": 0.0}}))
        emit("rlUpdated", step=int(message["step"]), skipped=False, loss=float(loss.item()), seconds=round(time.monotonic() - begun, 2), outDirectory=str(directory), rows=len(rows))
    emit("rlStopped", steps=step)
    return 0
