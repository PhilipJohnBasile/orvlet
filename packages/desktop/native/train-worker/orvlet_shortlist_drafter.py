# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Shortlist drafter training for the Orvlet Engine (row 1690).

Specification: specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md. Orvlet's own design from
open prior work: an EAGLE/EAGLE-3 style single-layer feature drafter fed by three target residual
streams and trained with training-time test, self-distilled on the target's own answers (Medusa-2),
then a rank-R shortlist preview of the output head initialized from a truncated SVD of that head
(SVD-softmax, Shim et al. 2017) and trained by forward KL to the dense head.

The format helpers at the top import nothing beyond the standard library, so the admission contract
can be tested without MLX. Training imports MLX only after the job has been checked.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import random
import time
from pathlib import Path
from typing import Any, Callable

MODEL_TYPE = "orvlet_shortlist_drafter"
FORMAT_VERSION = 1
WEIGHTS_NAME = "model.safetensors"
CONFIG_NAME = "config.json"
PROVENANCE_NAME = "orvlet-drafter-provenance.json"
PROBE_NAME = "orvlet-drafter-probe.json"
MAXIMUM_CANDIDATES = 1024
_HASH_CHUNK = 4 << 20


class DrafterJobError(ValueError):
    """The job or its target cannot be used; nothing is written."""


# --------------------------------------------------------------------------------------------
# Format (dependency-free)


def default_feature_layers(layers: int) -> list[int]:
    return [2, layers // 2, layers - 3]


def drafter_config(target: dict[str, Any], feature_layers: list[int], window: int, rank: int | None,
                   candidates: int | None, feature_norm: bool = True,
                   intermediate_size: int | None = None) -> dict[str, Any]:
    """The `config.json` of a drafter for a Qwen3 `target` config."""
    hidden = int(target["hidden_size"])
    heads = int(target["num_attention_heads"])
    config = {
        "model_type": MODEL_TYPE,
        "orvlet_drafter_format": FORMAT_VERSION,
        "target": {
            "model_type": target["model_type"],
            "hidden_size": hidden,
            "num_hidden_layers": int(target["num_hidden_layers"]),
            "vocab_size": int(target["vocab_size"]),
        },
        "feature_layers": list(feature_layers),
        "feature_norm": bool(feature_norm),
        "layer": {
            "hidden_size": hidden,
            "intermediate_size": int(intermediate_size or target["intermediate_size"]),
            "num_attention_heads": heads,
            "num_key_value_heads": int(target.get("num_key_value_heads", heads)),
            "head_dim": int(target.get("head_dim") or hidden // heads),
            "rms_norm_eps": float(target.get("rms_norm_eps", 1e-6)),
            "rope_theta": float(target.get("rope_theta", 1_000_000)),
            "attention_window": int(window),
        },
        "shortlist": None if rank is None else {"rank": int(rank), "candidates": int(candidates)},
    }
    validate_drafter_config(config, target)
    return config


def validate_drafter_config(config: dict[str, Any], target: dict[str, Any]) -> None:
    """The Engine's admission rules (NativeShortlistHead.prepare), checked before anything is written."""
    if config.get("model_type") != MODEL_TYPE or config.get("orvlet_drafter_format") != FORMAT_VERSION:
        raise DrafterJobError("not an Orvlet shortlist drafter config of format %d" % FORMAT_VERSION)
    if target.get("model_type") != "qwen3":
        raise DrafterJobError("shortlist drafters draft for a local Qwen3 MLX text target")
    declared = config.get("target") or {}
    for key in ("hidden_size", "num_hidden_layers", "vocab_size"):
        if declared.get(key) != target.get(key):
            raise DrafterJobError("drafter target %s does not match the target" % key)
    layers = int(target["num_hidden_layers"])
    if layers < 6:
        raise DrafterJobError("the target needs at least six layers")
    feature = config.get("feature_layers")
    if not isinstance(feature, list) or len(feature) != 3 or not all(isinstance(v, int) and 0 <= v < layers for v in feature):
        raise DrafterJobError("the drafter must name three feature layers inside the target")
    layer = config.get("layer") or {}
    for key in ("hidden_size", "intermediate_size", "num_attention_heads", "num_key_value_heads", "attention_window"):
        value = layer.get(key)
        if not isinstance(value, int) or not 0 < value <= 1 << 20:
            raise DrafterJobError("the drafter layer has no valid %s" % key)
    if layer["hidden_size"] != target["hidden_size"]:
        raise DrafterJobError("the drafter width must equal the target hidden size")
    if layer["num_attention_heads"] % layer["num_key_value_heads"]:
        raise DrafterJobError("attention heads must be a multiple of key/value heads")
    if layer["attention_window"] < 16:
        raise DrafterJobError("the attention window must be at least 16 positions")
    shortlist = config.get("shortlist")
    if shortlist is not None:
        rank, candidates = shortlist.get("rank"), shortlist.get("candidates")
        if not isinstance(rank, int) or not 1 <= rank <= layer["hidden_size"]:
            raise DrafterJobError("shortlist rank out of range")
        if not isinstance(candidates, int) or not 1 <= candidates <= min(MAXIMUM_CANDIDATES, target["vocab_size"]):
            raise DrafterJobError("shortlist candidate count out of range")


def expected_shapes(config: dict[str, Any]) -> dict[str, list[int]]:
    """Every tensor the Engine expects for `config`, by name."""
    layer, target = config["layer"], config["target"]
    hidden, vocabulary, feature = layer["hidden_size"], target["vocab_size"], target["hidden_size"]
    heads, kv, head_dim = layer["num_attention_heads"], layer["num_key_value_heads"], layer.get("head_dim") or hidden // layer["num_attention_heads"]
    intermediate = layer["intermediate_size"]
    shapes = {
        "embed.weight": [vocabulary, hidden],
        "fuse.weight": [hidden, 3 * feature],
        "layer.self_attn.q_proj.weight": [heads * head_dim, 2 * hidden],
        "layer.self_attn.k_proj.weight": [kv * head_dim, 2 * hidden],
        "layer.self_attn.v_proj.weight": [kv * head_dim, 2 * hidden],
        "layer.self_attn.o_proj.weight": [hidden, heads * head_dim],
        "layer.mlp.gate_proj.weight": [intermediate, hidden],
        "layer.mlp.up_proj.weight": [intermediate, hidden],
        "layer.mlp.down_proj.weight": [hidden, intermediate],
        "layer.input_layernorm.weight": [hidden],
        "layer.hidden_norm.weight": [hidden],
        "layer.post_attention_layernorm.weight": [hidden],
        "norm.weight": [hidden],
        "output.weight": [vocabulary, hidden],
    }
    if config.get("feature_norm"):
        for index in range(3):
            shapes["fuse_norms.%d.weight" % index] = [feature]
    if config.get("shortlist"):
        rank = config["shortlist"]["rank"]
        shapes["shortlist.down.weight"] = [rank, hidden]
        shapes["shortlist.up.weight"] = [vocabulary, rank]
    return shapes


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while chunk := handle.read(_HASH_CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def target_inventory(directory: Path) -> dict[str, str]:
    """SHA-256 of every direct `.safetensors`, `.json` and `.jinja` file of the target folder."""
    files = sorted(p for p in Path(directory).iterdir()
                   if p.is_file() and p.suffix in (".safetensors", ".json", ".jinja"))
    return {p.name: file_sha256(p) for p in files}


def read_records(path: Path, limit: int = 100_000) -> list[dict[str, Any]]:
    """JSONL records: {"tokens": [...]}, {"messages": [...]} or {"prompt": "..."}."""
    records = []
    with open(path, "r", encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            line = line.strip()
            if not line:
                continue
            record = json.loads(line)
            if not isinstance(record, dict) or not any(k in record for k in ("tokens", "messages", "prompt")):
                raise DrafterJobError("dataset line %d has no tokens, messages or prompt" % number)
            records.append(record)
            if len(records) >= limit:
                break
    if not records:
        raise DrafterJobError("the dataset is empty")
    return records


def split_held_out(count: int, fraction: float, seed: int) -> tuple[list[int], list[int]]:
    order = list(range(count))
    random.Random(seed).shuffle(order)
    held = max(1, int(round(count * fraction))) if count > 1 else 0
    return sorted(order[held:]), sorted(order[:held])


def write_json_atomic(path: Path, value: Any) -> None:
    temporary = path.with_name(".partial-" + path.name)
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(value, handle, indent=2, sort_keys=True)
        handle.write("\n")
    os.replace(temporary, path)


# --------------------------------------------------------------------------------------------
# MLX model and training


def _mlx():
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim

    return mx, nn, optim


def build_modules():
    """Defines the MLX drafter classes (deferred so the format helpers need no MLX)."""
    mx, nn, _ = _mlx()

    class Attention(nn.Module):
        def __init__(self, layer):
            super().__init__()
            hidden = layer["hidden_size"]
            self.heads = layer["num_attention_heads"]
            self.kv_heads = layer["num_key_value_heads"]
            self.head_dim = layer.get("head_dim") or hidden // self.heads
            self.scale = self.head_dim ** -0.5
            self.q_proj = nn.Linear(2 * hidden, self.heads * self.head_dim, bias=False)
            self.k_proj = nn.Linear(2 * hidden, self.kv_heads * self.head_dim, bias=False)
            self.v_proj = nn.Linear(2 * hidden, self.kv_heads * self.head_dim, bias=False)
            self.o_proj = nn.Linear(self.heads * self.head_dim, hidden, bias=False)
            self.rope = nn.RoPE(self.head_dim, traditional=False, base=layer["rope_theta"])

        def project(self, x, offset=0):
            B, L, _ = x.shape
            q = self.q_proj(x).reshape(B, L, self.heads, self.head_dim).transpose(0, 2, 1, 3)
            k = self.k_proj(x).reshape(B, L, self.kv_heads, self.head_dim).transpose(0, 2, 1, 3)
            v = self.v_proj(x).reshape(B, L, self.kv_heads, self.head_dim).transpose(0, 2, 1, 3)
            q, k = self.rope(q, offset=offset), self.rope(k, offset=offset)
            repeat = self.heads // self.kv_heads
            if repeat > 1:
                k = mx.repeat(k, repeat, axis=1)
                v = mx.repeat(v, repeat, axis=1)
            return q, k, v

    class MLP(nn.Module):
        def __init__(self, hidden, intermediate):
            super().__init__()
            self.gate_proj = nn.Linear(hidden, intermediate, bias=False)
            self.up_proj = nn.Linear(hidden, intermediate, bias=False)
            self.down_proj = nn.Linear(intermediate, hidden, bias=False)

        def __call__(self, x):
            return self.down_proj(nn.silu(self.gate_proj(x)) * self.up_proj(x))

    class Layer(nn.Module):
        def __init__(self, layer):
            super().__init__()
            hidden, eps = layer["hidden_size"], layer["rms_norm_eps"]
            self.self_attn = Attention(layer)
            self.mlp = MLP(hidden, layer["intermediate_size"])
            self.input_layernorm = nn.RMSNorm(hidden, eps=eps)
            self.hidden_norm = nn.RMSNorm(hidden, eps=eps)
            self.post_attention_layernorm = nn.RMSNorm(hidden, eps=eps)

    class Factors(nn.Module):
        def __init__(self, hidden, rank, vocabulary):
            super().__init__()
            self.down = nn.Linear(hidden, rank, bias=False)
            self.up = nn.Linear(rank, vocabulary, bias=False)

        def __call__(self, x):
            return self.up(self.down(x))

    class Drafter(nn.Module):
        def __init__(self, config):
            super().__init__()
            self._settings = Settings(config)
            layer, target = config["layer"], config["target"]
            hidden, vocabulary, feature = layer["hidden_size"], target["vocab_size"], target["hidden_size"]
            self.window = layer["attention_window"]
            self.embed = nn.Embedding(vocabulary, hidden)
            self.fuse = nn.Linear(3 * feature, hidden, bias=False)
            if config.get("feature_norm"):
                self.fuse_norms = [nn.RMSNorm(feature, eps=layer["rms_norm_eps"]) for _ in range(3)]
            self.layer = Layer(layer)
            self.norm = nn.RMSNorm(hidden, eps=layer["rms_norm_eps"])
            self.output = nn.Linear(hidden, vocabulary, bias=False)
            if config.get("shortlist"):
                self.shortlist = Factors(hidden, config["shortlist"]["rank"], vocabulary)

        @property
        def config(self):
            return self._settings.value

        def fused(self, features):
            if self.config.get("feature_norm"):
                parts = mx.split(features, 3, axis=-1)
                features = mx.concatenate([norm(part) for norm, part in zip(self.fuse_norms, parts)], axis=-1)
            return self.fuse(features)

        def steps(self, tokens, hidden0, count):
            """Training-time test: `count` drafter outputs `[B, L, H]` for entries pairing the token
            at p + 1 (`tokens`) with features at p (`hidden0`). Step s feeds step s - 1's output at
            p - 1 back as the hidden input and attends to step-0 keys up to p - s and to its own
            chained entries at p - s + 1 ... p, exactly as chained decoding sees them."""
            layer, attention = self.layer, self.layer.self_attn
            B, L, _ = hidden0.shape
            embeddings = layer.input_layernorm(self.embed(tokens))
            positions = mx.arange(L)
            query_pos, key_pos = positions[:, None], positions[None, :]
            outputs, keys, values = [], [], []
            hidden = hidden0
            for step in range(count):
                if step > 0:
                    previous = outputs[-1]
                    hidden = mx.concatenate([mx.zeros_like(previous[:, :1]), previous[:, :-1]], axis=1)
                normed = layer.hidden_norm(hidden)
                q, k, v = attention.project(mx.concatenate([embeddings, normed], axis=-1))
                keys.append(k)
                values.append(v)
                allowed = (key_pos <= query_pos - step) & (key_pos > query_pos - self.window)
                scores = (q * attention.scale) @ keys[0].transpose(0, 1, 3, 2)
                scores = mx.where(allowed, scores, mx.array(-1e9, dtype=scores.dtype))
                columns, chained_values = [scores], []
                for earlier in range(1, step + 1):
                    shift = step - earlier  # entry made at chained step `earlier` sits at p - shift
                    k_e, v_e = keys[earlier], values[earlier]
                    if shift:
                        pad = mx.zeros_like(k_e[:, :, :shift])
                        k_e = mx.concatenate([pad, k_e[:, :, :-shift]], axis=2)
                        v_e = mx.concatenate([mx.zeros_like(v_e[:, :, :shift]), v_e[:, :, :-shift]], axis=2)
                    columns.append(mx.sum(q * attention.scale * k_e, axis=-1, keepdims=True))
                    chained_values.append(v_e)
                weights = mx.softmax(mx.concatenate(columns, axis=-1).astype(mx.float32), axis=-1).astype(q.dtype)
                attended = weights[..., :L] @ values[0]
                for index, v_e in enumerate(chained_values):
                    attended = attended + weights[..., L + index:L + index + 1] * v_e
                attended = attended.transpose(0, 2, 1, 3).reshape(B, L, -1)
                h = normed + attention.o_proj(attended)
                outputs.append(h + layer.mlp(layer.post_attention_layernorm(h)))
            return outputs

    Drafter.Factors = Factors
    return Drafter


class Settings:
    """Holds a plain config on a module without MLX treating it as parameters."""

    def __init__(self, value):
        self.value = value


def target_features(model, tokens, feature_layers):
    """One frozen target forward: the residual streams entering `feature_layers` (concatenated,
    `[B, L, 3T]`) and the output logits."""
    mx, _, _ = _mlx()
    from mlx_lm.models.base import create_attention_mask

    inner = model.model
    h = inner.embed_tokens(tokens)
    mask = create_attention_mask(h, None)
    captured = []
    for index, layer in enumerate(inner.layers):
        if index in feature_layers:
            captured.append(h)
        h = layer(h, mask, None)
    h = inner.norm(h)
    logits = inner.embed_tokens.as_linear(h) if model.args.tie_word_embeddings else model.lm_head(h)
    ordered = [captured[sorted(feature_layers).index(i)] for i in feature_layers]
    return mx.stop_gradient(mx.concatenate(ordered, axis=-1)), mx.stop_gradient(logits)


def output_matrix(model):
    """The target's output head as a dense matrix `[V, T]` (dequantized when needed)."""
    mx, nn, _ = _mlx()
    head = model.model.embed_tokens if model.args.tie_word_embeddings else model.lm_head
    if isinstance(head, (nn.QuantizedLinear, nn.QuantizedEmbedding)):
        return mx.dequantize(head.weight, head.scales, head.biases, head.group_size, head.bits)
    return head.weight


def embedding_matrix(model):
    mx, nn, _ = _mlx()
    embed = model.model.embed_tokens
    if isinstance(embed, nn.QuantizedEmbedding):
        return mx.dequantize(embed.weight, embed.scales, embed.biases, embed.group_size, embed.bits)
    return embed.weight


def svd_factors(weight, rank):
    """`up [V, R]` and `down [R, H]` with `up @ down` the best rank-R approximation of `weight`
    restricted to its top right singular vectors, from the small `H x H` Gram matrix."""
    import numpy as np

    mx, _, _ = _mlx()
    w = np.array(weight.astype(mx.float32))
    gram = w.T.astype(np.float64) @ w.astype(np.float64)
    values, vectors = np.linalg.eigh(gram)
    order = np.argsort(values)[::-1][:rank]
    sigma = np.sqrt(np.maximum(values[order], 1e-12))
    right = vectors[:, order]  # [H, R]
    up = (w @ right) / np.sqrt(sigma)[None, :]
    down = np.sqrt(sigma)[:, None] * right.T
    return mx.array(up.astype(np.float32)), mx.array(down.astype(np.float32))


def make_batches(sequences, batch_tokens, maximum_length, seed):
    """Length-sorted batches of right-padded sequences, shuffled per epoch by the caller."""
    order = sorted(range(len(sequences)), key=lambda i: len(sequences[i]))
    batches, current, longest = [], [], 0
    for index in order:
        length = min(len(sequences[index]), maximum_length)
        if current and max(longest, length) * (len(current) + 1) > batch_tokens:
            batches.append(current)
            current, longest = [], 0
        current.append(index)
        longest = max(longest, length)
    if current:
        batches.append(current)
    random.Random(seed).shuffle(batches)
    return batches


def pad_batch(sequences, indices, maximum_length):
    mx, _, _ = _mlx()
    rows = [sequences[i][:maximum_length] for i in indices]
    length = max(len(r) for r in rows)
    tokens = [r + [0] * (length - len(r)) for r in rows]
    valid = [[1] * len(r) + [0] * (length - len(r)) for r in rows]
    return mx.array(tokens, dtype=mx.int32), mx.array(valid, dtype=mx.float32)


def run_drafter_training(job: dict[str, Any], emit: Callable[..., None], control) -> int:
    """`orvlet_train.py drafter-train <job.json>`: dense drafter, then shortlist, then export."""
    mx, nn, optim = _mlx()
    import numpy as np
    from mlx.utils import tree_flatten
    from mlx_lm import load as load_target

    started_at = time.time()
    model_path = Path(job["modelPath"]).expanduser().resolve()
    output = Path(job["outputDirectory"]).expanduser().resolve()
    config_path = model_path / "config.json"
    target_config = json.loads(config_path.read_text(encoding="utf-8"))
    if target_config.get("model_type") != "qwen3":
        raise DrafterJobError("shortlist drafters draft for a local Qwen3 MLX text target")
    layers = int(target_config["num_hidden_layers"])
    feature_layers = job.get("featureLayers") or default_feature_layers(layers)
    rank, candidates = int(job.get("rank", 128)), int(job.get("candidates", 128))
    window = int(job.get("window", 2048))
    seed = int(job.get("seed", 1690))
    ttt = max(1, min(4, int(job.get("trainingTimeTestSteps", 3))))
    max_length = int(job.get("maxSequenceLength", 1024))
    batch_tokens = int(job.get("batchTokens", 4096))
    dense_steps, shortlist_steps = int(job.get("denseSteps", 1000)), int(job.get("shortlistSteps", 400))
    learning_rate = float(job.get("learningRate", 3e-4))
    shortlist_rate = float(job.get("shortlistLearningRate", 1e-3))
    recall_weight = float(job.get("recallWeight", 1.0))
    eval_every = int(job.get("evalEvery", 200))
    config = drafter_config(target_config, feature_layers, window, rank, candidates,
                            feature_norm=bool(job.get("featureNorm", True)))
    dense_config = dict(config, shortlist=None)
    if output.exists() and any(output.iterdir()):
        raise DrafterJobError("the output directory must be new or empty")
    output.mkdir(parents=True, exist_ok=True)

    inventory_before = target_inventory(model_path)
    data_path = Path(job["dataPath"]).expanduser().resolve()
    data_sha = file_sha256(data_path)
    records = read_records(data_path, int(job.get("maxRecords", 100_000)))
    mx.random.seed(seed)
    random.seed(seed)
    # Bounded memory: do not let MLX's buffer cache grow without limit on a shared Mac.
    mx.set_cache_limit(int(job.get("cacheLimitBytes", 4 << 30)))
    model, tokenizer = load_target(str(model_path))
    model.freeze()
    emit("started", pid=os.getpid(), records=len(records), featureLayers=feature_layers, rank=rank,
         candidates=candidates, window=window)

    # Data: rendered prompts, answered greedily by the target itself when selfDistill is on.
    prompts, sequences = [], []
    for record in records:
        if "tokens" in record:
            sequences.append([int(t) for t in record["tokens"]])
            prompts.append(None)
            continue
        messages = [dict(m) for m in (record.get("messages") or [{"role": "user", "content": record["prompt"]}])]
        suffix = job.get("userSuffix")
        users = [m for m in messages if m.get("role") == "user"]
        if suffix and users:
            users[-1]["content"] = str(users[-1]["content"]) + suffix
        if messages[-1].get("role") == "assistant" and not job.get("selfDistill", True):
            text = tokenizer.apply_chat_template(messages, tokenize=False)
            sequences.append(tokenizer.encode(text, add_special_tokens=False))
            prompts.append(None)
            continue
        prompt_messages = messages[:-1] if messages[-1].get("role") == "assistant" else messages
        text = tokenizer.apply_chat_template(prompt_messages, tokenize=False, add_generation_prompt=True)
        prompts.append(tokenizer.encode(text, add_special_tokens=False))
        sequences.append(None)
    pending = [i for i, p in enumerate(prompts) if p is not None]
    # The generated sequences can be kept and reused, bound to the dataset, target and settings.
    cache_path = Path(job["sequencesCache"]).expanduser() if job.get("sequencesCache") else None
    cache_key = hashlib.sha256(json.dumps([data_sha, inventory_before, job.get("userSuffix"), job.get("maxNewTokens", 256),
                                           max_length, int(job.get("maxRecords", 100_000))]).encode()).hexdigest()
    if cache_path and cache_path.exists():
        cached = json.loads(cache_path.read_text(encoding="utf-8"))
        if cached.get("key") != cache_key or len(cached.get("sequences", [])) != len(sequences):
            raise DrafterJobError("the sequences cache was made for another dataset, target or settings")
        sequences = cached["sequences"]
        pending = []
        emit("progress", stage="data", cached=len(sequences))
    if pending:
        from mlx_lm.generate import BatchGenerator

        max_new = int(job.get("maxNewTokens", 256))
        chunk = int(job.get("generationBatch", 32))
        for start in range(0, len(pending), chunk):
            if control is not None and control.request == "stop":
                emit("stopped", stage="data")
                return 1
            group = pending[start:start + chunk]
            # Greedy answers as token ids (the generator's default sampler is argmax), so the drafter
            # learns the exact token sequence the target chooses.
            generator = BatchGenerator(model, stop_tokens=[[t] for t in tokenizer.eos_token_ids])
            uids = generator.insert([prompts[i][:max_length] for i in group], [max_new] * len(group))
            answers = {uid: [] for uid in uids}
            while responses := generator.next_generated():
                for response in responses:
                    answers[response.uid].append(int(response.token))
            generator.close()
            for index, uid in zip(group, uids):
                sequences[index] = (prompts[index] + answers[uid])[:max_length]
            emit("progress", stage="data", generated=min(start + chunk, len(pending)), total=len(pending))
    if cache_path and not cache_path.exists():
        write_json_atomic(cache_path, {"key": cache_key, "sequences": sequences})
    if job.get("dataOnly"):
        emit("completed", stage="data", sequences=len(sequences))
        return 0
    sequences = [s for s in sequences if s and len(s) >= ttt + 3]
    train_ids, held_ids = split_held_out(len(sequences), float(job.get("heldOutFraction", 0.05)), seed)
    train_seqs = [sequences[i] for i in train_ids]
    held_seqs = [sequences[i] for i in held_ids]
    emit("dataset", train=len(train_seqs), heldOut=len(held_seqs),
         trainTokens=sum(len(s) for s in train_seqs), heldOutTokens=sum(len(s) for s in held_seqs))

    Drafter = build_modules()
    drafter = Drafter(dense_config)
    drafter.embed.weight = embedding_matrix(model).astype(mx.bfloat16)
    drafter.output.weight = output_matrix(model).astype(mx.bfloat16)
    drafter.embed.freeze()
    drafter.output.freeze()
    mx.eval(drafter.parameters())

    step_weights = [0.8 ** s for s in range(ttt)]

    top_k = int(job.get("distillTopK", 32))

    def dense_inputs(tokens, valid):
        """The frozen target's features and its top-k next-token distribution (renormalized), so
        the loss never holds a second full-vocabulary tensor."""
        features, logits = target_features(model, tokens, feature_layers)
        logits = logits[:, 1:].astype(mx.float32)
        ids = mx.argpartition(-logits, kth=top_k - 1, axis=-1)[..., :top_k]
        probabilities = mx.softmax(mx.take_along_axis(logits, ids, axis=-1), axis=-1)
        mx.eval(features, ids, probabilities)
        return tokens, valid, features, ids, probabilities

    def dense_loss(module, tokens, valid, features, ids, probabilities):
        next_tokens = tokens[:, 1:]
        hidden0 = module.fused(features[:, :-1])
        outputs = module.steps(next_tokens, hidden0, ttt)
        L = next_tokens.shape[1]
        position = mx.arange(L)[None, :]
        total, count = 0.0, 0.0
        for step, out in enumerate(outputs):
            logits = module.output(module.norm(out)).astype(mx.float32)
            logp = mx.take_along_axis(logits, ids, axis=-1) - mx.logsumexp(logits, axis=-1, keepdims=True)
            weight = valid[:, 1:] * (position >= step)
            per = -mx.sum(probabilities * logp, axis=-1)
            total = total + step_weights[step] * mx.sum(per * weight)
            count = count + step_weights[step] * mx.sum(weight)
        return total / mx.maximum(count, 1.0)

    def agreement(module, sequences_, limit=64):
        """Held-out top-1 agreement of drafter step 0 (and chained steps) with the target."""
        hits = [0] * ttt
        seen = [0] * ttt
        for start in range(0, min(limit, len(sequences_)), 8):
            tokens, valid = pad_batch(sequences_, list(range(start, min(start + 8, len(sequences_), limit))), max_length)
            features, logits = target_features(model, tokens, feature_layers)
            target_top = mx.argmax(logits[:, 1:], axis=-1)
            outputs = module.steps(tokens[:, 1:], module.fused(features[:, :-1]), ttt)
            L = tokens.shape[1] - 1
            for step, out in enumerate(outputs):
                guess = mx.argmax(module.output(module.norm(out)), axis=-1)
                weight = valid[:, 1:] * (mx.arange(L)[None, :] >= step)
                hits[step] += int(mx.sum((guess == target_top) * weight).item())
                seen[step] += int(mx.sum(weight).item())
        return [h / max(1, s) for h, s in zip(hits, seen)], seen

    def train_stage(stage, module, loss_fn, steps, rate, prepare):
        optimizer = optim.AdamW(learning_rate=optim.join_schedules(
            [optim.linear_schedule(rate * 0.01, rate, max(1, steps // 20)),
             optim.cosine_decay(rate, max(1, steps - steps // 20), rate * 0.05)], [max(1, steps // 20)]),
            weight_decay=0.0, bias_correction=True)
        value_and_grad = nn.value_and_grad(module, loss_fn)
        curve, step, epoch = [], 0, 0
        while step < steps:
            for batch in make_batches(train_seqs, batch_tokens, max_length, seed + epoch):
                if step >= steps:
                    break
                if control is not None and control.request == "stop":
                    emit("stopped", stage=stage, step=step)
                    raise KeyboardInterrupt
                tokens, valid = pad_batch(train_seqs, batch, max_length)
                loss, grads = value_and_grad(module, *prepare(tokens, valid))
                grads, norm = optim.clip_grad_norm(grads, 1.0)
                optimizer.update(module, grads)
                mx.eval(module.parameters(), optimizer.state, loss)
                step += 1
                value = float(loss.item())
                if not math.isfinite(value):
                    raise DrafterJobError("%s loss became non-finite at step %d" % (stage, step))
                if step % 10 == 0 or step == 1:
                    curve.append([step, value])
                    emit("progress", stage=stage, step=step, steps=steps, loss=value,
                         peakMemoryGB=round(mx.get_peak_memory() / 1e9, 2))
                if eval_every and step % eval_every == 0 and stage == "dense":
                    rates, _ = agreement(module, held_seqs)
                    emit("validation", stage=stage, step=step, heldOutTop1Agreement=rates)
            epoch += 1
        return curve

    try:
        before_agreement, _ = agreement(drafter, held_seqs)
        if job.get("denseFrom"):
            # Stage 1 already ran in an earlier job: load its dense export (checked like the Engine does).
            source = Path(job["denseFrom"]).expanduser().resolve()
            if json.loads((source / CONFIG_NAME).read_text(encoding="utf-8")) != json.loads(json.dumps(dense_config)):
                raise DrafterJobError("denseFrom was trained with a different config")
            loaded = mx.load(str(source / WEIGHTS_NAME))
            expected = expected_shapes(dense_config)
            if set(loaded) != set(expected) or any(list(loaded[k].shape) != v for k, v in expected.items()):
                raise DrafterJobError("denseFrom has the wrong tensors")
            drafter.load_weights(list(loaded.items()))
            previous = source / PROVENANCE_NAME
            dense_curve = json.loads(previous.read_text())["losses"]["dense"] if previous.exists() else []
        else:
            prior_curve = []
            if job.get("denseInit"):
                # Continue stage 1 from an earlier dense export (a long run split into bounded jobs);
                # the optimizer and its schedule restart.
                source = Path(job["denseInit"]).expanduser().resolve()
                if json.loads((source / CONFIG_NAME).read_text(encoding="utf-8")) != json.loads(json.dumps(dense_config)):
                    raise DrafterJobError("denseInit was trained with a different config")
                frozen = ("embed.weight", "output.weight")
                drafter.load_weights([(k, v if k in frozen else v.astype(mx.float32))
                                      for k, v in mx.load(str(source / WEIGHTS_NAME)).items()])
                previous = source / PROVENANCE_NAME
                prior_curve = json.loads(previous.read_text())["losses"]["dense"] if previous.exists() else []
            offset = prior_curve[-1][0] if prior_curve else 0
            dense_curve = prior_curve + [[offset + step, loss] for step, loss in
                                         train_stage("dense", drafter, dense_loss, dense_steps, learning_rate, dense_inputs)]
        dense_agreement, agreement_counts = agreement(drafter, held_seqs, limit=len(held_seqs))
        emit("validation", stage="dense", heldOutTop1Agreement=dense_agreement, positions=agreement_counts)
        dense_dir = output / "dense"
        dense_dir.mkdir()
        export(drafter, dense_config, dense_dir)
        write_json_atomic(dense_dir / PROVENANCE_NAME, {"losses": {"dense": dense_curve},
                                                        "heldOutTop1AgreementDense": dense_agreement})
        if job.get("denseOnly"):
            emit("completed", stage="dense", outputDirectory=str(dense_dir), heldOutTop1Agreement=dense_agreement)
            return 0

        # Stage 2: shortlist factors on the frozen dense drafter.
        drafter.freeze()
        factors = Drafter.Factors(config["layer"]["hidden_size"], rank, config["target"]["vocab_size"])
        up, down = svd_factors(drafter.output.weight, rank)
        factors.up.weight = up
        factors.down.weight = down
        drafter.shortlist = factors
        drafter._settings = Settings(config)
        drafter.shortlist.unfreeze()

        def shortlist_inputs(tokens):
            features, _ = target_features(model, tokens, feature_layers)
            outputs = drafter.steps(tokens[:, 1:], drafter.fused(features[:, :-1]), ttt)
            n = mx.stop_gradient(mx.concatenate([drafter.norm(o) for o in outputs], axis=1))
            dense_logits = mx.stop_gradient(drafter.output(n).astype(mx.float32))
            return n, dense_logits

        def shortlist_prepare(tokens, valid):
            n, dense_logits = shortlist_inputs(tokens)
            mx.eval(n, dense_logits)
            return n, dense_logits, mx.concatenate([valid[:, 1:]] * ttt, axis=1)

        def shortlist_loss(module, n, dense_logits, weight):
            preview = nn.log_softmax(module.shortlist(n).astype(mx.float32), axis=-1)
            dense_p = mx.softmax(dense_logits, axis=-1)
            kl = -mx.sum(dense_p * preview, axis=-1)
            top = mx.argmax(dense_logits, axis=-1)
            recall = -mx.take_along_axis(preview, top[..., None], axis=-1).squeeze(-1)
            return mx.sum((kl + recall_weight * recall) * weight) / mx.maximum(mx.sum(weight), 1.0)

        def recall(sequences_):
            hit, seen = 0, 0
            for start in range(0, len(sequences_), 8):
                tokens, valid = pad_batch(sequences_, list(range(start, min(start + 8, len(sequences_)))), max_length)
                n, dense_logits = shortlist_inputs(tokens)
                weight = mx.concatenate([valid[:, 1:]] * ttt, axis=1)
                preview = drafter.shortlist(n)
                ids = mx.argpartition(-preview, kth=candidates - 1, axis=-1)[..., :candidates]
                top = mx.argmax(dense_logits, axis=-1)
                inside = mx.any(ids == top[..., None], axis=-1)
                hit += int(mx.sum(inside * weight).item())
                seen += int(mx.sum(weight).item())
            return hit, seen

        svd_hit, svd_seen = recall(held_seqs)
        emit("validation", stage="shortlist", initialization="svd", recallHits=svd_hit, positions=svd_seen)
        shortlist_curve = train_stage("shortlist", drafter, shortlist_loss, shortlist_steps, shortlist_rate,
                                      shortlist_prepare)
        trained_hit, trained_seen = recall(held_seqs)
        emit("validation", stage="shortlist", initialization="trained", recallHits=trained_hit, positions=trained_seen)
    except KeyboardInterrupt:
        return 1

    export(drafter, config, output)
    probe = held_seqs[0][:96] if held_seqs else train_seqs[0][:96]
    write_probe(model, drafter, feature_layers, probe, candidates, output / PROBE_NAME)
    inventory_after = target_inventory(model_path)
    if inventory_after != inventory_before:
        raise DrafterJobError("the target files changed during training")
    provenance = {
        "format": "orvlet.shortlist-drafter-provenance",
        "version": 1,
        "target": {"path": str(model_path), "files": inventory_before, "unchangedAfterTraining": True},
        "dataset": {"path": str(data_path), "sha256": data_sha, "records": len(records),
                    "trainSequences": len(train_seqs), "heldOutSequences": len(held_seqs),
                    "trainTokens": sum(len(s) for s in train_seqs), "selfDistill": bool(job.get("selfDistill", True))},
        "hyperparameters": {"featureLayers": feature_layers, "window": window, "rank": rank, "candidates": candidates,
                            "trainingTimeTestSteps": ttt, "maxSequenceLength": max_length, "batchTokens": batch_tokens,
                            "denseSteps": dense_steps, "shortlistSteps": shortlist_steps, "learningRate": learning_rate,
                            "shortlistLearningRate": shortlist_rate, "recallWeight": recall_weight, "seed": seed},
        "losses": {"dense": dense_curve, "shortlist": shortlist_curve},
        "evaluation": {
            "heldOutTop1AgreementBeforeTraining": before_agreement,
            "heldOutTop1AgreementDense": dense_agreement, "agreementPositions": agreement_counts,
            "candidateRecall": {"svdInitialization": {"hits": svd_hit, "positions": svd_seen},
                                "trained": {"hits": trained_hit, "positions": trained_seen}},
        },
        "weights": {"shortlist": file_sha256(output / WEIGHTS_NAME), "dense": file_sha256(output / "dense" / WEIGHTS_NAME)},
        "runtime": {"mlx": _version("mlx"), "mlx-lm": _version("mlx-lm"), "seconds": round(time.time() - started_at, 1)},
    }
    write_json_atomic(output / PROVENANCE_NAME, provenance)
    emit("completed", outputDirectory=str(output), recall={"svd": [svd_hit, svd_seen], "trained": [trained_hit, trained_seen]})
    return 0


def _version(name):
    try:
        from importlib.metadata import version

        return version(name)
    except Exception:
        return None


def export(drafter, config, directory: Path) -> None:
    """Writes `config.json` and `model.safetensors` (bfloat16) atomically, checked against the
    Engine's expected tensor names and shapes."""
    mx, _, _ = _mlx()
    from mlx.utils import tree_flatten

    weights = {name: value.astype(mx.bfloat16) for name, value in tree_flatten(drafter.parameters())}
    expected = expected_shapes(config)
    if set(weights) != set(expected) or any(list(weights[k].shape) != v for k, v in expected.items()):
        raise DrafterJobError("the drafter's tensors do not match its config")
    temporary = directory / (".partial-" + WEIGHTS_NAME)
    mx.save_safetensors(str(temporary), weights, metadata={"format": "mlx"})
    os.replace(temporary, directory / WEIGHTS_NAME)
    write_json_atomic(directory / CONFIG_NAME, config)


def write_probe(model, drafter, feature_layers, tokens, candidates, path: Path) -> None:
    """Step-0 shortlist candidates over a fixed token row, so the Engine can check its drafter
    computes what training computed (agreement rate, not bit identity)."""
    mx, _, _ = _mlx()
    row = mx.array([tokens], dtype=mx.int32)
    features, _ = target_features(model, row, feature_layers)
    out = drafter.steps(row[:, 1:], drafter.fused(features[:, :-1]), 1)[0]
    n = drafter.norm(out)[0]
    preview = drafter.shortlist(n)
    ids = mx.argpartition(-preview, kth=candidates - 1, axis=-1)[..., :candidates]
    rows = drafter.output.weight[ids]
    exact = (rows @ n[..., None]).squeeze(-1)
    best = mx.take_along_axis(ids, mx.argmax(exact, axis=-1, keepdims=True), axis=-1).squeeze(-1)
    write_json_atomic(path, {"tokens": [int(t) for t in tokens], "candidates": [int(t) for t in best.tolist()]})
