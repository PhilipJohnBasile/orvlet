# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Real-model rank backend of the distributed gradient job (parity row 1563).

`workload.kind == "sft-lora"`: a local MLX model with LoRA adapters trained on a local JSONL file. It is the
rank protocol of ``orvlet_distributed_rank_row1563.py`` with a different gradient source, and it reuses the SFT/LoRA
worker's building blocks (``orvlet_train.offline_environment``, mlx-lm ``load``, ``linear_to_lora_layers`` with the
same rank/scale/num_layers parameters, mlx-lm ``default_loss``). The coordinator owns the update, so a rank applies
the reduced SGD step instead of running mlx-lm's Adam loop (specs/train-distributed-orchestration-row-1563.md).

The model is cast to float32 so that a shard-wise gradient and the full-batch gradient agree to float rounding.
"""

import hashlib
import json
import os

import numpy as np


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def model_revision(model_path: str) -> str:
    """SHA-256 over config.json and every *.safetensors file (sorted; name and bytes)."""
    digest = hashlib.sha256()
    names = ["config.json"] + sorted(n for n in os.listdir(model_path) if n.endswith(".safetensors"))
    for name in names:
        digest.update(name.encode("utf-8") + b"\0")
        with open(os.path.join(model_path, name), "rb") as handle:
            while True:
                chunk = handle.read(8 * 1024 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
    return digest.hexdigest()


def data_revision(data_path: str) -> str:
    digest = hashlib.sha256()
    with open(data_path, "rb") as handle:
        while True:
            chunk = handle.read(8 * 1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def record_text(record: dict, tokenizer) -> str:
    if isinstance(record.get("text"), str):
        return record["text"]
    if isinstance(record.get("prompt"), str) and isinstance(record.get("completion"), str):
        return record["prompt"] + record["completion"]
    if isinstance(record.get("messages"), list):
        return tokenizer.apply_chat_template(record["messages"], tokenize=False)
    raise ValueError("a dataset record needs text, prompt+completion or messages")


def read_examples(data_path: str, tokenizer, max_length: int):
    examples = []
    with open(data_path, "r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            tokens = list(tokenizer.encode(record_text(json.loads(line), tokenizer)))
            eos = getattr(tokenizer, "eos_token_id", None)
            if eos is not None and (not tokens or tokens[-1] != eos):
                tokens.append(eos)
            if len(tokens) < 2:
                continue
            examples.append(tokens[:max_length])
    if not examples:
        raise ValueError("the dataset has no usable examples")
    return examples


class SftLoraBackend:
    def setup(self, seed: int, rank: int, world: int, workload: dict) -> dict:
        from orvlet_train import offline_environment

        offline_environment()
        import mlx.core as mx
        import mlx.nn as nn
        from mlx.utils import tree_flatten
        from mlx_lm.tuner.trainer import default_loss
        from mlx_lm.tuner.utils import linear_to_lora_layers
        from mlx_lm.utils import load

        self.mx = mx
        self.nn = nn
        mx.set_default_device(mx.gpu if workload.get("device") == "gpu" else mx.cpu)
        model_path = workload["modelPath"]
        data_path = workload["dataPath"]
        revision_model = model_revision(model_path)
        revision_data = data_revision(data_path)
        model, tokenizer = load(model_path, tokenizer_config={"trust_remote_code": False})
        model.set_dtype(mx.float32)
        model.freeze()
        mx.random.seed(seed)
        linear_to_lora_layers(
            model,
            int(workload["numLayers"]),
            {"rank": int(workload["loraRank"]), "scale": float(workload["loraScale"]), "dropout": 0.0},
        )
        examples = read_examples(data_path, tokenizer, int(workload["maxSequenceLength"]))
        shard = examples[rank::world]
        if not shard:
            raise ValueError("rank %d has no examples; the dataset has %d for %d ranks" % (rank, len(examples), world))
        width = max(len(tokens) for tokens in shard)
        batch = np.zeros((len(shard), width), dtype=np.int32)
        lengths = np.zeros((len(shard), 2), dtype=np.int32)
        for row, tokens in enumerate(shard):
            batch[row, : len(tokens)] = tokens
            # default_loss counts target steps offset..length inclusive; the last real target is step len-1, so a
            # padded batch never counts a pad token and the loss does not depend on how examples are batched.
            lengths[row] = (0, len(tokens) - 1)
        self.batch = mx.array(batch)
        self.lengths = mx.array(lengths)
        self.model = model
        entries = sorted(tree_flatten(model.trainable_parameters()), key=lambda item: item[0])
        self.names = [name for name, _ in entries]
        self.shapes = [tuple(value.shape) for _, value in entries]
        self.sizes = [int(np.prod(shape)) for shape in self.shapes]
        params = np.concatenate([np.array(value, dtype=np.float32).reshape(-1) for _, value in entries])

        def loss_fn(model, batch, lengths):
            return default_loss(model, batch, lengths)

        self.value_and_grad = nn.value_and_grad(model, loss_fn)
        return {
            "modelRevision": revision_model,
            "dataRevision": revision_data,
            "shardSamples": int(len(shard)),
            "params": params.astype(np.float32),
        }

    def _load_params(self, params: np.ndarray):
        from mlx.utils import tree_unflatten

        mx = self.mx
        offset = 0
        items = []
        for name, shape, size in zip(self.names, self.shapes, self.sizes):
            items.append((name, mx.array(params[offset : offset + size].reshape(shape))))
            offset += size
        self.model.update(tree_unflatten(items))

    def gradient(self, params: np.ndarray):
        from mlx.utils import tree_flatten

        mx = self.mx
        self._load_params(params)
        (loss, tokens), grads = self.value_and_grad(self.model, self.batch, self.lengths)
        flat = {name: value for name, value in tree_flatten(grads)}
        parts = [flat[name] for name in self.names]
        mx.eval(loss, tokens, *parts)
        vector = np.concatenate([np.array(part, dtype=np.float32).reshape(-1) for part in parts])
        return float(loss.item()), vector.astype(np.float32), int(tokens.item())


def reference(args: dict) -> dict:
    """The equivalent single-rank, full-batch job: the same recipe over the whole file, plain SGD."""
    from orvlet_distributed_rank_row1563 import b64, params_digest

    workload = args["workload"]
    backend = SftLoraBackend()
    info = backend.setup(int(args["seed"]), 0, 1, workload)
    params = info["params"]
    lr = np.float32(args["learningRate"])
    grads, losses = [], []
    for _ in range(int(args["steps"])):
        loss, grad, _count = backend.gradient(params)
        grads.append(b64(grad))
        losses.append(loss)
        params = (params - lr * grad).astype(np.float32)
    return {
        "modelRevision": info["modelRevision"],
        "dataRevision": info["dataRevision"],
        "initialParamsDigest": params_digest(info["params"]),
        "gradients": grads,
        "losses": losses,
        "finalParams": b64(params),
        "finalParamsDigest": params_digest(params),
    }
