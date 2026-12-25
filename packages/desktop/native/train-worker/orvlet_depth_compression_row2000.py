# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Depth compression with CKA layer clustering and LoRA recovery (row 2000).

Specification: specs/depth-compression-cka-lora-row-2000.md. Reads a local, unquantized MLX
Qwen3 folder, measures linear CKA between adjacent decoder layers' input residual streams on a
calibration split, groups adjacent similar layers, fuses each group into one layer (the medoid, or
the member-wise weight mean), optionally recovers quality with LoRA on the training split, and
reports held-out loss, parameters and token rate before and after. No network and no downloads.

The pure planning functions import only numpy so they can be tested without MLX; the run path
imports MLX and mlx-lm lazily.
"""

from __future__ import annotations

import json
import math
import os
import random
import shutil
import time

MAX_LAYERS = 512
MODEL_TYPES = ("qwen3",)
TOKENIZER_FILES = (
    "tokenizer.json",
    "tokenizer_config.json",
    "special_tokens_map.json",
    "added_tokens.json",
    "vocab.json",
    "merges.txt",
    "chat_template.jinja",
    "generation_config.json",
)
LORA_KEYS = ("self_attn.q_proj", "self_attn.k_proj", "self_attn.v_proj", "self_attn.o_proj",
             "mlp.gate_proj", "mlp.up_proj", "mlp.down_proj")


class DepthCompressionError(ValueError):
    """The job or model cannot be compressed; nothing is promoted."""


# ---------------------------------------------------------------------------------------------
# Pure planning (numpy only)


def linear_cka(left, right):
    """Linear CKA between two `[samples, features]` matrices, in [0, 1]."""
    import numpy

    a = numpy.asarray(left, dtype=numpy.float64)
    b = numpy.asarray(right, dtype=numpy.float64)
    if a.ndim != 2 or b.ndim != 2 or a.shape[0] != b.shape[0] or a.shape[0] < 2:
        raise DepthCompressionError("cka-shape", "CKA needs two [samples, features] matrices with the same samples.")
    a = a - a.mean(axis=0, keepdims=True)
    b = b - b.mean(axis=0, keepdims=True)
    cross = a.T @ b
    left_gram = a.T @ a
    right_gram = b.T @ b
    denominator = math.sqrt(float((left_gram * left_gram).sum()) * float((right_gram * right_gram).sum()))
    if denominator <= 0:
        return 0.0
    return max(0.0, min(1.0, float((cross * cross).sum()) / denominator))


def cka_matrix(activations):
    """Symmetric layer-to-layer CKA matrix for a list of `[samples, features]` arrays."""
    count = len(activations)
    if count < 2:
        raise DepthCompressionError("cka-shape", "CKA needs at least two layers.")
    matrix = [[1.0] * count for _ in range(count)]
    for left in range(count):
        for right in range(left + 1, count):
            value = linear_cka(activations[left], activations[right])
            matrix[left][right] = value
            matrix[right][left] = value
    return matrix


def adjacent_clusters(matrix, threshold, min_group=2):
    """Single-linkage clusters over adjacent layers whose CKA reaches `threshold`."""
    count = len(matrix)
    clusters, current = [], [0]
    for index in range(1, count):
        if matrix[index - 1][index] >= threshold:
            current.append(index)
        else:
            clusters.append(current)
            current = [index]
    clusters.append(current)
    return [cluster for cluster in clusters if len(cluster) >= min_group]


def _medoid(cluster, matrix):
    best, best_score = cluster[0], -math.inf
    for index in cluster:
        others = [matrix[index][other] for other in cluster if other != index]
        score = sum(others) / len(others) if others else 1.0
        if score > best_score:
            best, best_score = index, score
    return best


def plan_depth(matrix, threshold, min_group=2, max_remove_fraction=0.5, minimum_layers=2):
    """Which layers to keep and which old layers each kept layer merges.

    Returns `{"keep": [{"representative": old, "members": [old, ...]}, ...], "removed": [...],
    "clusters": [[old, ...], ...]}` in new depth order. The removal budget
    `floor(layers * max_remove_fraction)` is never exceeded, and at least `minimum_layers` remain.
    """
    count = len(matrix)
    if count < minimum_layers + 1:
        raise DepthCompressionError("depth-too-small", "The model has too few layers to compress.")
    clusters = adjacent_clusters(matrix, threshold, min_group)
    if not clusters:
        raise DepthCompressionError("no-similar-layers", "No adjacent layers reach the CKA threshold.")
    budget = min(int(count * max_remove_fraction), count - minimum_layers,
                 sum(len(cluster) - 1 for cluster in clusters))
    # Prefer the most similar clusters when the budget cannot merge all of them. A cluster larger
    # than the remaining budget is truncated to the first `remaining + 1` members; the rest stay as
    # singleton layers, so the removal cap is exact.
    ranked = sorted(clusters, key=lambda cluster: -sum(matrix[p][p + 1] for p in cluster[:-1]))
    selected, remaining = {}, budget
    for cluster in ranked:
        if remaining <= 0:
            break
        take = min(len(cluster), remaining + 1)
        if take < min_group:
            continue
        selected[cluster[0]] = cluster[:take]
        remaining -= take - 1
    keep, removed = [], []
    index = 0
    while index < count:
        members = selected.get(index)
        if members is not None:
            representative = _medoid(members, matrix)
            keep.append({"representative": representative, "members": list(members)})
            removed.extend(layer for layer in members if layer != representative)
            index = members[-1] + 1
        else:
            keep.append({"representative": index, "members": [index]})
            index += 1
    if len(keep) < minimum_layers:
        raise DepthCompressionError("depth-too-small", "The removal budget leaves fewer than %d layers." % minimum_layers)
    return {"keep": keep, "removed": removed, "clusters": clusters}


def validate_job(job):
    if not isinstance(job, dict):
        raise DepthCompressionError("job-invalid", "The job must be a JSON object.")
    for key in ("input", "output"):
        value = job.get(key)
        if not isinstance(value, str) or not value.startswith("/"):
            raise DepthCompressionError("job-invalid", "%s must be an absolute path." % key)
    input_path, output_path = os.path.realpath(job["input"]), os.path.realpath(job["output"])
    if input_path == output_path or output_path.startswith(input_path + os.sep):
        raise DepthCompressionError("job-invalid", "output must not be the input folder or inside it.")
    corpus = job.get("corpus")
    if not isinstance(corpus, list) or not corpus or not all(isinstance(path, str) and os.path.isfile(path) for path in corpus):
        raise DepthCompressionError("job-invalid", "corpus must list readable local files.")
    cka = job.get("cka", {})
    threshold = cka.get("threshold", 0.9)
    if not isinstance(threshold, (int, float)) or not 0 < float(threshold) <= 1:
        raise DepthCompressionError("job-invalid", "cka.threshold must be in (0, 1].")
    if int(cka.get("minGroup", 2)) < 2 or int(cka.get("minGroup", 2)) > 16:
        raise DepthCompressionError("job-invalid", "cka.minGroup must be 2..16.")
    fraction = cka.get("maxRemoveFraction", 0.5)
    if not isinstance(fraction, (int, float)) or not 0 < float(fraction) < 1:
        raise DepthCompressionError("job-invalid", "cka.maxRemoveFraction must be in (0, 1).")
    tokens = int(cka.get("calibrationTokens", 512))
    if tokens < 16 or tokens > 1 << 20:
        raise DepthCompressionError("job-invalid", "cka.calibrationTokens must be 16..1048576.")
    recovery = job.get("recovery", {"mode": "none"})
    if not isinstance(recovery, dict) or recovery.get("mode", "none") not in ("none", "lora"):
        raise DepthCompressionError("job-invalid", "recovery.mode must be none or lora.")
    if recovery.get("mode") == "lora":
        steps = int(recovery.get("steps", 200))
        if not 1 <= steps <= 100000:
            raise DepthCompressionError("job-invalid", "recovery.steps must be 1..100000.")
        if not 1 <= int(recovery.get("rank", 8)) <= 256:
            raise DepthCompressionError("job-invalid", "recovery.rank must be 1..256.")
        if not 0 < float(recovery.get("learningRate", 1e-3)) <= 0.1:
            raise DepthCompressionError("job-invalid", "recovery.learningRate must be in (0, 0.1].")
        if not 1 <= int(recovery.get("batch", 4)) <= 64:
            raise DepthCompressionError("job-invalid", "recovery.batch must be 1..64.")
        if not 8 <= int(recovery.get("length", 64)) <= 4096:
            raise DepthCompressionError("job-invalid", "recovery.length must be 8..4096.")
    floor = job.get("qualityFloor", {"maxLossRatio": 1.5})
    if not isinstance(floor.get("maxLossRatio", 1.5), (int, float)) or float(floor.get("maxLossRatio", 1.5)) < 1:
        raise DepthCompressionError("job-invalid", "qualityFloor.maxLossRatio must be at least 1.")
    return job


# ---------------------------------------------------------------------------------------------
# MLX path


def _model_from_folder(folder):
    import mlx.core as mx
    from mlx_lm.models import qwen3

    config_path = os.path.join(folder, "config.json")
    with open(config_path, "r", encoding="utf-8") as handle:
        config = json.load(handle)
    if config.get("model_type") not in MODEL_TYPES:
        raise DepthCompressionError("unsupported-model", "Depth compression supports qwen3 MLX folders.")
    if config.get("quantization"):
        raise DepthCompressionError("quantized-model", "Depth compression needs an unquantized MLX folder.")
    layers = int(config.get("num_hidden_layers", 0))
    if not 2 <= layers <= MAX_LAYERS:
        raise DepthCompressionError("unsupported-model", "num_hidden_layers must be 2..%d." % MAX_LAYERS)
    fields = {key for key in qwen3.ModelArgs.__dataclass_fields__} if hasattr(qwen3.ModelArgs, "__dataclass_fields__") else None
    arguments = {key: value for key, value in config.items() if fields is None or key in fields}
    model = qwen3.Model(qwen3.ModelArgs(**arguments))
    weights = mx.load(os.path.join(folder, "model.safetensors"))
    model.load_weights(list(weights.items()))
    model.set_dtype(mx.float32)
    mx.eval(model.parameters())
    return model, config


def _clean_weights(model):
    from mlx.utils import tree_flatten

    tensors = {}
    for key, value in tree_flatten(model.parameters()):
        name = ".".join(key) if isinstance(key, tuple) else key
        if ".lora_a" in name or ".lora_b" in name or name.endswith(".dropout"):
            continue
        tensors[name.replace(".linear.", ".")] = value
    return tensors


def _save_folder(folder, model, config, source):
    import mlx.core as mx

    if os.path.exists(folder):
        shutil.rmtree(folder)
    os.makedirs(folder)
    weights = {name: value.astype(mx.float16) for name, value in _clean_weights(model).items()}
    mx.save_safetensors(os.path.join(folder, "model.safetensors"), weights)
    for name in TOKENIZER_FILES:
        source_file = os.path.join(source, name)
        if os.path.isfile(source_file):
            shutil.copy(source_file, os.path.join(folder, name))
    with open(os.path.join(folder, "config.json"), "w", encoding="utf-8") as handle:
        json.dump(config, handle, indent=1, sort_keys=True)
    return weights


def _activation_rows(model, tokens, maximum):
    import mlx.core as mx
    from mlx_lm.models.base import create_attention_mask

    inputs = mx.array([tokens[:maximum]])
    hidden = model.model.embed_tokens(inputs)
    mask = create_attention_mask(hidden, None)
    rows = [hidden[0]]
    for layer in model.model.layers:
        hidden = layer(hidden, mask, None)
        rows.append(hidden[0])
    mx.eval(*rows)
    return rows


def _tokenize(corpus, tokenizer_path):
    from tokenizers import Tokenizer

    tokenizer = Tokenizer.from_file(tokenizer_path)

    def encode(path):
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            return tokenizer.encode(handle.read()).ids

    return [token for path in corpus for token in encode(path)]


def _evaluate(model, tokens, length=64):
    import mlx.core as mx
    import mlx.nn as nn

    if len(tokens) < length + 2:
        raise DepthCompressionError("corpus-too-small", "The corpus has too few tokens for evaluation.")
    total, count = 0.0, 0
    vocab = int(model.model.embed_tokens.weight.shape[0])
    for start in range(0, len(tokens) - length - 1, length):
        x = mx.array([tokens[start:start + length]])
        y = mx.array([tokens[start + 1:start + length + 1]])
        logits = model(x).astype(mx.float32)
        loss = nn.losses.cross_entropy(logits.reshape(-1, vocab), y.reshape(-1))
        total += float(mx.mean(loss)) * length
        count += length
    return total / max(count, 1)


def _tokens_per_second(model, prompt, steps=48, repeats=3):
    """Median of `repeats` single-token decode runs after a 5-token warmup."""
    import statistics
    import time as timing

    import mlx.core as mx
    from mlx_lm.models.cache import make_prompt_cache

    def once():
        cache = make_prompt_cache(model)
        logits = model(mx.array([prompt]), cache=cache)
        token = mx.argmax(logits[0, -1])
        mx.eval(token)
        for _ in range(5):
            logits = model(mx.array([[int(token)]]), cache=cache)
            token = mx.argmax(logits[0, -1])
            mx.eval(token)
        started = timing.perf_counter()
        for _ in range(steps):
            logits = model(mx.array([[int(token)]]), cache=cache)
            token = mx.argmax(logits[0, -1])
            mx.eval(token)
        elapsed = timing.perf_counter() - started
        return steps / elapsed if elapsed > 0 else 0.0

    return float(statistics.median(once() for _ in range(max(1, repeats))))


def run(job_path, emit=lambda event, **fields: None, control=None):
    """Compresses the job's model and returns the receipt; raises DepthCompressionError."""
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    import numpy

    with open(job_path, "r", encoding="utf-8") as handle:
        job = validate_job(json.load(handle))
    started = time.time()
    model, config = _model_from_folder(job["input"])
    tokenizer_path = os.path.join(job["input"], "tokenizer.json")
    if not os.path.isfile(tokenizer_path):
        raise DepthCompressionError("tokenizer-missing", "The input folder has no tokenizer.json.")
    ids = _tokenize(job["corpus"], tokenizer_path)
    split = int(len(ids) * 0.9)
    train, held = ids[:split], ids[split:]
    if len(held) < 130:
        raise DepthCompressionError("corpus-too-small", "The held-out split has too few tokens.")
    layers = len(model.model.layers)

    emit("progress", phase="cka", layers=layers)
    rows = _activation_rows(model, train, int(job.get("cka", {}).get("calibrationTokens", 512)))
    # CKA of each layer's residual update, not of the residual stream itself: adjacent streams are
    # always close, so the update is what distinguishes layers that compute similar functions.
    updates = [numpy.asarray(rows[index + 1]) - numpy.asarray(rows[index]) for index in range(layers)]
    matrix = cka_matrix(updates)
    plan = plan_depth(matrix, float(job.get("cka", {}).get("threshold", 0.9)),
                      int(job.get("cka", {}).get("minGroup", 2)),
                      float(job.get("cka", {}).get("maxRemoveFraction", 0.5)))
    merge = bool(job.get("cka", {}).get("merge", True))
    loss_before = _evaluate(model, held)
    rate_before = _tokens_per_second(model, train[:8])

    # Build the compressed weights from the original file, so no optimizer state leaks in.
    source_weights = mx.load(os.path.join(job["input"], "model.safetensors"))
    source_parameters = [value for value in source_weights.values()]
    compressed = {}
    for name, value in source_weights.items():
        if not name.startswith("model.layers."):
            compressed[name] = value
    for new_index, entry in enumerate(plan["keep"]):
        members = entry["members"] if merge else [entry["representative"]]
        for member in members:
            prefix = "model.layers.%d." % member
            for name, value in source_weights.items():
                if not name.startswith(prefix):
                    continue
                suffix = name[len(prefix):]
                target = "model.layers.%d.%s" % (new_index, suffix)
                if merge and target in compressed:
                    compressed[target] = compressed[target].astype(mx.float32) + value.astype(mx.float32)
                else:
                    compressed[target] = value
        if merge:
            for name in list(compressed):
                if name.startswith("model.layers.%d." % new_index):
                    compressed[name] = (compressed[name] / len(members)).astype(mx.float16)
        else:
            for name in list(compressed):
                if name.startswith("model.layers.%d." % new_index):
                    compressed[name] = compressed[name].astype(mx.float16)
    if not any(name.startswith("model.layers.%d." % (len(plan["keep"]) - 1)) for name in compressed):
        raise DepthCompressionError("merge-failed", "The compressed layer weights were not written.")
    del source_weights

    compressed_config = dict(config, num_hidden_layers=len(plan["keep"]))
    working = os.path.realpath(job["output"]) + ".partial"
    _save_folder(working, _reload(compressed, compressed_config), compressed_config, job["input"])
    compressed_model, _ = _model_from_folder(working)
    loss_compressed = _evaluate(compressed_model, held)
    rate_compressed = _tokens_per_second(compressed_model, train[:8])
    emit("progress", phase="compressed", layers=len(plan["keep"]), loss=loss_compressed)

    recovery = job.get("recovery", {"mode": "none"})
    rate_recovered, steps_run = rate_compressed, 0
    recovered_model = compressed_model
    if recovery.get("mode") == "lora":
        from mlx_lm.tuner.lora import LoRALinear
        from mlx_lm.tuner.utils import linear_to_lora_layers

        length = int(recovery.get("length", 64))
        batch = int(recovery.get("batch", 4))
        steps = int(recovery.get("steps", 200))
        rank = int(recovery.get("rank", 8))
        random.seed(int(recovery.get("seed", 2000)))
        mx.random.seed(int(recovery.get("seed", 2000)))
        linear_to_lora_layers(compressed_model, len(plan["keep"]),
                              {"rank": rank, "scale": float(recovery.get("scale", 20.0)),
                               "dropout": 0.0, "keys": list(LORA_KEYS)})
        compressed_model.freeze()
        compressed_model.unfreeze(keys=["lora_a", "lora_b"])
        trainable = compressed_model.trainable_parameters()
        if not trainable:
            raise DepthCompressionError("recovery-failed", "LoRA recovery left no trainable parameters.")
        optimizer = optim.AdamW(learning_rate=float(recovery.get("learningRate", 1e-3)), bias_correction=True)
        vocab = int(compressed_model.model.embed_tokens.weight.shape[0])
        if len(train) <= length + 1:
            raise DepthCompressionError("corpus-too-small", "The training split has too few tokens for LoRA recovery.")
        batches = [[random.randrange(0, len(train) - length - 1) for _ in range(batch)] for _ in range(steps)]

        def loss_fn(model, x, y):
            logits = model(x).astype(mx.float32)
            return mx.mean(nn.losses.cross_entropy(logits.reshape(-1, vocab), y.reshape(-1)))

        emit("progress", phase="lora", steps=steps, rank=rank)
        for index, step_starts in enumerate(batches):
            if control is not None and getattr(control, "request", None) in ("stop", "pause"):
                break
            x = mx.array([train[start:start + length] for start in step_starts])
            y = mx.array([train[start + 1:start + length + 1] for start in step_starts])
            loss, grads = nn.value_and_grad(compressed_model, loss_fn)(compressed_model, x, y)
            optimizer.update(compressed_model, grads)
            mx.eval(compressed_model.parameters(), optimizer.state)
            steps_run = index + 1
            if index % 50 == 0 or index == steps - 1:
                emit("progress", phase="lora-step", step=index, loss=float(loss))
        from mlx.utils import tree_unflatten

        # `fuse()` returns a new plain Linear; replace each wrapper so the saved weights carry the
        # recovery delta exactly once.
        fused = [(path, module.fuse()) for path, module in compressed_model.named_modules()
                 if isinstance(module, LoRALinear)]
        if fused:
            compressed_model.update_modules(tree_unflatten(fused))
        recovered_model = compressed_model
        rate_recovered = _tokens_per_second(recovered_model, train[:8])

    _save_folder(working, recovered_model, compressed_config, job["input"])
    loss_written = _evaluate(_model_from_folder(working)[0], held)
    ratio = loss_written / loss_before if loss_before > 0 else math.inf
    floor = float(job.get("qualityFloor", {}).get("maxLossRatio", 1.5))
    output = os.path.realpath(job["output"])
    if os.path.exists(output):
        shutil.rmtree(output)
    os.rename(working, output)
    receipt = {
        "object": "orvlet.depth-compression",
        "input": job["input"], "output": output,
        "modelType": config.get("model_type"),
        "layersBefore": layers, "layersAfter": len(plan["keep"]),
        "removedLayers": plan["removed"],
        "clusters": plan["clusters"],
        "merge": merge,
        "cka": [[round(value, 6) for value in row] for row in matrix],
        "parametersBefore": int(sum(numpy.size(value) for value in source_parameters)),
        "parametersAfter": int(sum(numpy.size(value) for value in _clean_weights(recovered_model).values())),
        "weightsBytesBefore": os.path.getsize(os.path.join(job["input"], "model.safetensors")),
        "weightsBytesAfter": os.path.getsize(os.path.join(output, "model.safetensors")),
        "lossBefore": loss_before,
        "lossAfterCompression": loss_compressed,
        "lossAfterRecovery": loss_written,
        "lossRatioAfterRecovery": ratio,
        "qualityFloor": floor,
        "promoted": ratio <= floor,
        "tokensPerSecondBefore": rate_before,
        "tokensPerSecondAfter": rate_recovered,
        "recovery": recovery.get("mode", "none"),
        "recoverySteps": steps_run,
        "seconds": round(time.time() - started, 2),
    }
    with open(os.path.join(output, "orvlet-depth-compression.json"), "w", encoding="utf-8") as handle:
        json.dump(receipt, handle, indent=1, sort_keys=True)
    emit("completed", **receipt)
    return receipt


def _reload(weights, config):
    import mlx.core as mx
    from mlx_lm.models import qwen3

    fields = {key for key in qwen3.ModelArgs.__dataclass_fields__} if hasattr(qwen3.ModelArgs, "__dataclass_fields__") else None
    model = qwen3.Model(qwen3.ModelArgs(**{key: value for key, value in config.items() if fields is None or key in fields}))
    model.load_weights(list(weights.items()))
    model.set_dtype(mx.float32)
    mx.eval(model.parameters())
    return model
