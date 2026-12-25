# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Dense-to-MoE upcycling for local checkpoints (specs/moe-upcycle-row2790.md).

A dense Qwen3-style checkpoint becomes a Qwen3-MoE checkpoint that mlx-lm loads: every decoder MLP is copied into
``num_experts`` SwitchLinear stacks and a router is added. The router is initialised by the caller (`normal` small
Gaussian, `zeros` uniform, or `dense` one-hot on expert 0) and can then be trained on the user's text while every
expert and attention weight stays frozen.

  python3 orvlet_moe_upcycle.py upcycle <config.json>     # {"modelPath","outDirectory","experts","routerInit","seed","expertNoise"}
  python3 orvlet_moe_upcycle.py train-router <config.json> # adds the training data and steps
"""

import json
import shutil
import sys
from pathlib import Path

ROUTER_INITS = ("normal", "zeros", "dense")
DENSE_TO_MOE_MODEL_TYPE = "qwen3_moe"
SUPPORTED_DENSE = ("qwen3",)


class UpcycleRefused(ValueError):
    """The checkpoint cannot be upcycled; nothing was written."""


def _config_for_moe(dense, experts, top_k):
    config = dict(dense)
    for key in ("quantization", "quantization_config"):
        config.pop(key, None)
    config["model_type"] = DENSE_TO_MOE_MODEL_TYPE
    config["architectures"] = ["Qwen3MoeForCausalLM"]
    config["num_experts"] = int(experts)
    config["num_experts_per_tok"] = int(top_k)
    config["decoder_sparse_step"] = 1
    config["mlp_only_layers"] = []
    config["moe_intermediate_size"] = int(dense["intermediate_size"])
    config["norm_topk_prob"] = True
    return config


def _router(experts, hidden, init, seed, mx):
    if init == "zeros":
        return mx.zeros((experts, hidden), dtype=mx.float32)
    if init == "dense":
        value = mx.full((experts, hidden), -10.0, dtype=mx.float32)
        # Expert 0 is the dense MLP; a strongly positive logit routes there until training moves it.
        value = mx.where(mx.arange(experts)[:, None] == 0, mx.zeros((experts, hidden), dtype=mx.float32), value)
        return value
    key = mx.random.key(seed)
    return (mx.random.normal((experts, hidden), key=key) * 0.02).astype(mx.float32)


def upcycle(model_path, out_directory, experts=4, top_k=1, router_init="normal", seed=2790, expert_noise=0.002):
    """Write an upcycled checkpoint; returns a summary with the router initialisation and tensor counts."""
    import mlx.core as mx

    if router_init not in ROUTER_INITS:
        raise UpcycleRefused("routerInit must be one of %s." % ", ".join(ROUTER_INITS))
    if isinstance(experts, bool) or not 2 <= int(experts) <= 64:
        raise UpcycleRefused("A dense model is upcycled to 2-64 experts.")
    if not 1 <= int(top_k) <= int(experts):
        raise UpcycleRefused("num_experts_per_tok must be from 1 to the expert count.")
    source = Path(model_path)
    config = json.loads((source / "config.json").read_text(encoding="utf-8"))
    if config.get("model_type") not in SUPPORTED_DENSE:
        raise UpcycleRefused("Upcycling reads a dense %s checkpoint; %s is %r." % (
            "/".join(SUPPORTED_DENSE), source.name, config.get("model_type")))
    if config.get("quantization"):
        raise UpcycleRefused("Upcycling needs unquantized weights; dequantize the checkpoint first.")
    files = sorted(source.glob("*.safetensors"))
    if not files:
        raise UpcycleRefused("%s holds no .safetensors weights." % source)
    if len(files) > 1:
        raise UpcycleRefused("Upcycling writes one safetensors file; this checkpoint is sharded into %d." % len(files))
    out = Path(out_directory)
    if out.exists():
        raise UpcycleRefused("%s already exists; upcycling never overwrites." % out)
    weights = mx.load(str(files[0]))
    hidden = int(config["hidden_size"])
    key = mx.random.key(seed + 17)
    result = {}
    expert_parameters = 0
    router_parameters = 0
    router_layers = 0
    import re
    for name, value in weights.items():
        match = re.match(r"(model\.layers\.(\d+)\.mlp\.)(gate_proj|up_proj|down_proj)\.weight$", name)
        if not match:
            result[name] = value
            continue
        if match.group(3) != "gate_proj":
            # Handled together with gate_proj so one dense MLP becomes one expert stack triple.
            continue
        prefix, layer_index = match.group(1), int(match.group(2))
        dense = {suffix: weights[prefix + suffix + ".weight"] for suffix in ("gate_proj", "up_proj", "down_proj")}
        for suffix, dense_weight in dense.items():
            copies = []
            for expert in range(int(experts)):
                if expert_noise <= 0:
                    copies.append(dense_weight.astype(mx.float32))
                else:
                    deviation = mx.sqrt(mx.mean(dense_weight.astype(mx.float32) ** 2))
                    noise = mx.random.normal(dense_weight.shape, key=mx.random.split(key, expert + 1 + layer_index * 8)[-1])
                    copies.append((dense_weight.astype(mx.float32) + noise * (deviation * expert_noise)).astype(dense_weight.dtype))
            stacked = mx.stack(copies, axis=0)
            result["%sswitch_mlp.%s.weight" % (prefix, suffix)] = stacked
            expert_parameters += stacked.size
        router = _router(int(experts), hidden, router_init, seed + layer_index + 101, mx)
        result[prefix + "gate.weight"] = router
        router_parameters += router.size
        router_layers += 1
        # The dense MLP tensors are replaced by the expert stacks; dropping these keys is what makes it a MoE.
    shutil.copytree(source, out, ignore=shutil.ignore_patterns("*.safetensors"))
    mx.save_safetensors(str(out / "model.safetensors"), result, metadata={"format": "pt"})
    (out / "config.json").write_text(json.dumps(_config_for_moe(config, experts, top_k), indent=2), encoding="utf-8")
    return {
        "modelPath": str(source), "outDirectory": str(out), "experts": int(experts), "topK": int(top_k),
        "routerInit": router_init, "seed": seed, "expertNoise": expert_noise,
        "routerLayers": router_layers, "routerParameters": int(router_parameters),
        "expertParameters": int(expert_parameters), "tensors": len(result),
        "fileBytes": (out / "model.safetensors").stat().st_size,
    }


def _batches(directory, tokenizer, length, batch_size, mx):
    import numpy as np

    rows = []
    for name in ("train.jsonl",):
        path = Path(directory) / name
        if not path.is_file():
            raise UpcycleRefused("Router training needs %s with text rows." % path)
        for line in path.read_text(encoding="utf-8").splitlines():
            value = json.loads(line)
            text = value.get("text") or value.get("completion") or ""
            if not text:
                continue
            ids = tokenizer.encode(text)[:length]
            if len(ids) >= 8:
                rows.append(ids)
    if len(rows) < batch_size:
        raise UpcycleRefused("Router training needs at least %d text rows of 8 tokens." % batch_size)
    rng = np.random.default_rng(2790)
    while True:
        order = rng.permutation(len(rows))[:batch_size]
        width = max(len(rows[index]) for index in order) - 1
        inputs = np.zeros((batch_size, width), dtype=np.int32)
        targets = np.zeros((batch_size, width), dtype=np.int32)
        mask = np.zeros((batch_size, width), dtype=np.float32)
        for position, index in enumerate(order):
            length = len(rows[index]) - 1
            inputs[position, :length] = rows[index][:-1]
            targets[position, :length] = rows[index][1:]  # next-token targets, not a copy of the inputs
            mask[position, :length] = 1.0
        yield mx.array(inputs), mx.array(targets), mx.array(mask)


def train_router(model_path, out_directory, data_directory, steps=100, batch_size=2, learning_rate=1e-3,
                 max_length=128, seed=2790, emit=None):
    """Train only the routers on local text, then write a copy with the trained routers and held-out losses."""
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    from mlx_lm.utils import load, save

    model, tokenizer, config = load(model_path, return_config=True)
    model.freeze()
    routers = []
    for index, layer in enumerate(model.layers):
        gate = getattr(getattr(layer, "mlp", None), "gate", None)
        if gate is None:
            continue
        gate.unfreeze()
        routers.append((index, gate))
    if not routers:
        raise UpcycleRefused("No MoE routers were found in %s." % model_path)
    optimizer = optim.Adam(learning_rate=learning_rate)

    def loss_fn(current_model, inputs, targets, mask):
        logits = current_model(inputs).astype(mx.float32)
        # Targets and mask are data: some mlx versions refuse to differentiate through the gather over indices.
        per_token = nn.losses.cross_entropy(logits, mx.stop_gradient(targets), reduction="none")
        mask = mx.stop_gradient(mask)
        return (per_token * mask).sum() / mask.sum()

    loss_and_grad = nn.value_and_grad(model, loss_fn)
    batches = _batches(data_directory, tokenizer, max_length, batch_size, mx)

    def held_out():
        rows = []
        path = Path(data_directory) / ("valid.jsonl" if (Path(data_directory) / "valid.jsonl").is_file() else "train.jsonl")
        for line in path.read_text(encoding="utf-8").splitlines()[:12]:
            text = json.loads(line).get("text") or json.loads(line).get("completion") or ""
            ids = tokenizer.encode(text)[:max_length]
            if len(ids) >= 8:
                rows.append(ids)
        total, count = 0.0, 0
        for ids in rows:
            tokens = mx.array([ids])
            loss = nn.losses.cross_entropy(model(tokens[:, :-1]).astype(mx.float32), tokens[:, 1:], reduction="mean")
            total += float(loss.item())
            count += 1
            mx.clear_cache()
        return total / max(1, count)

    before = held_out()
    losses = []
    # mlx-lm before 0.32 does not stop the gradient at the router's top-k indices, and mlx then refuses to differentiate the
    # gather over them. Top-k selection is not differentiable anyway, so training stops it here whatever the mlx-lm version.
    original_argpartition = mx.argpartition
    mx.argpartition = lambda *args, **kwargs: mx.stop_gradient(original_argpartition(*args, **kwargs))
    try:
        for step in range(1, int(steps) + 1):
            inputs, targets, mask = next(batches)
            loss, gradients = loss_and_grad(model, inputs, targets, mask)
            optimizer.update(model, gradients)
            mx.eval(model.parameters(), optimizer.state)
            losses.append(float(loss.item()))
            if emit is not None and (step == 1 or step % 10 == 0 or step == steps):
                emit({"event": "router-progress", "step": step, "loss": losses[-1]})
    finally:
        mx.argpartition = original_argpartition
    after = held_out()
    out = Path(out_directory)
    if out.exists():
        raise UpcycleRefused("%s already exists; training never overwrites." % out)
    save(out, model_path, model, tokenizer, config, donate_model=False)
    return {
        "routerLayers": len(routers), "steps": int(steps), "lossFirst": losses[0], "lossLast": losses[-1],
        "lossMeanFirstFive": sum(losses[:5]) / len(losses[:5]), "lossMeanLastFive": sum(losses[-5:]) / len(losses[-5:]),
        "heldOutBefore": before, "heldOutAfter": after, "outDirectory": str(out),
    }


def held_out_loss(folder, texts, max_length=128):
    """Mean next-token cross entropy of a local checkpoint over held-out texts (mlx-lm's own loader)."""
    import mlx.core as mx
    import mlx.nn as nn
    from mlx_lm.utils import load

    model, tokenizer = load(folder)
    total, count = 0.0, 0
    for text in texts:
        ids = (tokenizer.encode(text)[:max_length]) + [tokenizer.eos_token_id]
        tokens = mx.array([ids])
        loss = nn.losses.cross_entropy(model(tokens[:, :-1]).astype(mx.float32), tokens[:, 1:], reduction="mean")
        total += float(loss.item())
        count += 1
        mx.clear_cache()
    return total / max(1, count)


def upcycle_and_train(model_path, out_directory, data_path, experts=4, top_k=1, router_init="normal", steps=200,
                      batch_size=2, learning_rate=1e-3, max_length=128, seed=2790, emit=None):
    """Model Studio flow: upcycle, train only the routers on the first 80% of the user's rows, and compare held-out loss
    (the last 20%, at least 4 rows, never trained on) of the dense parent, the untrained upcycle and the trained routers."""
    import shutil
    import tempfile

    rows = []
    for line in Path(data_path).read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        value = json.loads(line)
        text = value.get("text") or value.get("completion") or ""
        if text:
            rows.append(text)
    held = max(4, len(rows) // 5)
    if len(rows) < held + 8:
        raise UpcycleRefused("Router training needs at least %d rows of text (the last %d are held out)." % (held + 8, held))
    train_rows, held_rows = rows[:-held], rows[-held:]
    out = Path(out_directory)
    if out.exists():
        raise UpcycleRefused("%s already exists; upcycling never overwrites." % out)
    out.parent.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=".upcycle-", dir=str(out.parent)))
    try:
        data = work / "data"
        data.mkdir()
        (data / "train.jsonl").write_text("".join(json.dumps({"text": text}) + "\n" for text in train_rows), encoding="utf-8")
        (data / "valid.jsonl").write_text("".join(json.dumps({"text": text}) + "\n" for text in held_rows), encoding="utf-8")
        if emit:
            emit({"event": "progress", "message": "Measuring the dense parent on %d held-out rows" % len(held_rows)})
        dense_loss = held_out_loss(model_path, held_rows, max_length)
        if emit:
            emit({"event": "progress", "message": "Upcycling to %d experts (top %d, router %s)" % (int(experts), int(top_k), router_init)})
        summary = upcycle(model_path, str(work / "upcycled"), experts, top_k, router_init, seed)
        untrained_loss = held_out_loss(str(work / "upcycled"), held_rows, max_length)
        if emit:
            emit({"event": "progress", "message": "Training the routers for %d steps" % int(steps)})
        training = train_router(str(work / "upcycled"), str(out), str(data), steps, batch_size, learning_rate, max_length, seed, emit=emit)
        trained_loss = held_out_loss(str(out), held_rows, max_length)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return {"experts": summary["experts"], "topK": summary["topK"], "routerInit": summary["routerInit"], "routerLayers": summary["routerLayers"],
            "trainRows": len(train_rows), "heldOutRows": len(held_rows), "steps": training["steps"],
            "denseLoss": dense_loss, "upcycledLoss": untrained_loss, "trainedLoss": trained_loss,
            "trainLossFirst": training["lossMeanFirstFive"], "trainLossLast": training["lossMeanLastFive"], "outDirectory": str(out)}


def main(argv):
    if len(argv) != 2:
        sys.stderr.write("usage: orvlet_moe_upcycle.py upcycle|train-router <config.json>\n")
        return 1
    config = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
    try:
        if argv[0] == "upcycle":
            summary = upcycle(config["modelPath"], config["outDirectory"], config.get("experts", 4), config.get("topK", 1),
                              config.get("routerInit", "normal"), config.get("seed", 2790), config.get("expertNoise", 0.002))
        elif argv[0] == "train-router":
            summary = train_router(config["modelPath"], config["outDirectory"], config["dataDirectory"],
                                   config.get("steps", 100), config.get("batchSize", 2), config.get("learningRate", 1e-3),
                                   config.get("maxLength", 128), config.get("seed", 2790),
                                   emit=lambda event: print(json.dumps(event), flush=True))
        else:
            sys.stderr.write("unknown mode %r\n" % argv[0])
            return 1
    except UpcycleRefused as error:
        sys.stderr.write("REFUSED: %s\n" % error)
        return 2
    print(json.dumps({"event": "upcycle-result", "result": summary}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
