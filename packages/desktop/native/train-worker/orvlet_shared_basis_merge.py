# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Merge LoRA adapters through shared update directions (specs/train-shared-basis-merge-row-2004.md).

Each adapter updates a projection by ``scale * B^T A^T`` (mlx-lm layout). Stack the row factors
``A^T``, keep the top-``k`` directions of their aggregate Gram matrix, and sum every adapter's
projection onto that shared basis. The merged factors are ``A = Q`` and ``B^T = sum(scale B^T A^T
Q^T)`` with scale 1, so the saved adapter is ordinary LoRA at rank ``k``.

The module also scores held-out next-token NLL for the base, each individual adapter and the merged
adapter. Pure merge math uses NumPy; model loading and scoring use mlx-lm's public API.
"""

import json
import math
import os
from pathlib import Path

import numpy as np

REPORT_FORMAT = "orvlet.lora-merge-report"


def _pairs(tensors, source):
    """``{module: (lora_a, lora_b)}`` with both factors present for every module."""
    modules = {}
    for name, value in tensors.items():
        if name.endswith(".lora_a"):
            modules.setdefault(name[: -len(".lora_a")], {})["a"] = np.asarray(value)
        elif name.endswith(".lora_b"):
            modules.setdefault(name[: -len(".lora_b")], {})["b"] = np.asarray(value)
    if not modules:
        raise ValueError("%s holds no LoRA tensors (lora_a/lora_b)." % source)
    for module, pair in modules.items():
        if "a" not in pair or "b" not in pair:
            raise ValueError("%s has an incomplete LoRA pair for %s." % (source, module))
        a, b = pair["a"], pair["b"]
        if a.ndim != 2 or b.ndim != 2 or a.shape[1] != b.shape[0]:
            raise ValueError(
                "%s has incompatible LoRA shapes for %s: %s and %s." % (source, module, a.shape, b.shape)
            )
    return {module: (pair["a"], pair["b"]) for module, pair in modules.items()}


def validate_adapters(adapters):
    """Refuse different bases, tensor layouts or projection shapes before anything is written."""
    if len(adapters) < 2:
        raise ValueError("Merging by shared basis needs at least two adapters; this request has %d." % len(adapters))
    reference = _pairs(adapters[0]["tensors"], adapters[0].get("name", "adapter 1"))
    for adapter in adapters[1:]:
        current = _pairs(adapter["tensors"], adapter.get("name", "adapter"))
        if set(current) != set(reference):
            missing = sorted(set(reference) - set(current))[:3]
            extra = sorted(set(current) - set(reference))[:3]
            raise ValueError(
                "Adapters must adapt the same projections; %s differs (missing %s, extra %s)."
                % (adapter.get("name", "adapter"), missing or "none", extra or "none")
            )
        for module, (a, b) in current.items():
            ref_a, ref_b = reference[module]
            if a.shape != ref_a.shape or b.shape != ref_b.shape:
                raise ValueError(
                    "Adapters must share LoRA shapes and rank; %s has %s/%s against %s/%s."
                    % (module, a.shape, b.shape, ref_a.shape, ref_b.shape)
                )


def merge_rank(total_rank, shared_rank, input_dim):
    """The output rank: at least 1, at most the stacked rank and the input width."""
    if isinstance(shared_rank, bool) or not isinstance(shared_rank, int) or shared_rank < 1:
        raise ValueError("sharedRank must be a positive integer.")
    return max(1, min(shared_rank, total_rank, input_dim))


def merge_tensors(adapters, shared_rank):
    """Merge adapter factor dictionaries; returns ``(merged_tensors, stats)``."""
    validate_adapters(adapters)
    pairs = [_pairs(adapter["tensors"], adapter.get("name", "adapter")) for adapter in adapters]
    modules = pairs[0]
    module_ranks = [sum(pair[module][0].shape[1] for pair in pairs) for module in modules]
    total_rank = module_ranks[0]
    input_dim = min(pair[module][0].shape[0] for pair in pairs for module in modules)
    rank = merge_rank(min(module_ranks), shared_rank, input_dim)
    merged = {}
    retained_energy = 0.0
    total_energy = 0.0
    for module in modules:
        row_factors = []
        effective_b = []
        for adapter, pair in zip(adapters, pairs):
            a, b = pair[module]
            scale = float(adapter.get("scale", 1.0))
            if not math.isfinite(scale) or scale <= 0:
                raise ValueError("%s has an invalid LoRA scale for %s." % (adapter.get("name", "adapter"), module))
            row_factors.append(a.T.astype(np.float64))
            effective_b.append(scale * b.astype(np.float64))
        stacked = np.concatenate(row_factors, axis=0)
        # Exact low-rank SVD of the stacked update D = blockdiag(B_i^T) @ stacked:
        # stacked = U S Vh, M = blockdiag(B_i^T) U S, M = Um Sm Vhm, so D's right vectors are Vhm @ Vh.
        u_rows, s_rows, vh_rows = np.linalg.svd(stacked, full_matrices=False)
        out_dim = effective_b[0].shape[1]
        block = np.zeros((out_dim * len(effective_b), stacked.shape[0]), dtype=np.float64)
        offset = 0
        for index, b in enumerate(effective_b):
            rows = b.shape[0]
            block[index * out_dim : (index + 1) * out_dim, offset : offset + rows] = b.T
            offset += rows
        compact = block @ (u_rows * s_rows[None, :])
        _, singular, vh_compact = np.linalg.svd(compact, full_matrices=False)
        basis = (vh_compact @ vh_rows)[:rank]
        coefficient = np.zeros((out_dim, rank), dtype=np.float64)
        for b, rows in zip(effective_b, row_factors):
            coefficient += b.T @ (rows @ basis.T)
        merged[module + ".lora_a"] = basis.T.astype(np.float32)
        merged[module + ".lora_b"] = coefficient.T.astype(np.float32)
        energy = singular * singular
        retained_energy += float(energy[:rank].sum())
        total_energy += float(energy.sum())
    stats = {
        "sharedRank": rank,
        "totalRank": total_rank,
        "modules": len(modules),
        "retainedEnergy": retained_energy / total_energy if total_energy > 0 else 0.0,
    }
    return merged, stats


def retention(base_loss, individual_loss, merged_loss, minimum_gain=0.01):
    """Measured gain the merge keeps from one adapter's held-out gain, or ``None`` without a gain."""
    if individual_loss >= base_loss - minimum_gain:
        return None
    return (base_loss - merged_loss) / (base_loss - individual_loss)


def load_adapter(path):
    """Read one adapter folder into NumPy tensors plus the scale and layer count it was trained with."""
    import mlx.core as mx

    directory = Path(path)
    config_path = directory / "adapter_config.json"
    weights_path = directory / "adapters.safetensors"
    if not config_path.is_file() or not weights_path.is_file():
        raise ValueError("%s is not a trained adapter folder (adapter_config.json and adapters.safetensors)." % directory)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    parameters = config.get("lora_parameters") or {}
    return {
        "name": str(config.get("name") or directory.name),
        "scale": float(parameters.get("scale", 20.0)),
        "numLayers": config.get("num_layers"),
        "config": config,
        "tensors": {name: np.asarray(value) for name, value in mx.load(str(weights_path)).items()},
    }


def held_out_texts(path):
    """Read a JSONL held-out file of ``{"text": ...}`` rows; refuse anything else rather than guess."""
    texts = []
    for number, line in enumerate(Path(path).read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as error:
            raise ValueError("%s line %d is not JSON: %s" % (path, number, error)) from error
        text = row.get("text") if isinstance(row, dict) else None
        if not isinstance(text, str) or not text.strip():
            raise ValueError("%s line %d has no non-empty text field." % (path, number))
        texts.append(text)
    if not texts:
        raise ValueError("%s has no held-out examples." % path)
    return texts


def next_token_nll(model, tokenizer, texts, max_sequence_length):
    """Mean next-token negative log-likelihood over every scored token of the held-out texts."""
    import mlx.core as mx
    import mlx.nn as nn

    total = 0.0
    tokens = 0
    for text in texts:
        ids = tokenizer.encode(text)[: int(max_sequence_length)]
        if len(ids) < 2:
            continue
        inputs = mx.array(ids[:-1])[None, :]
        targets = mx.array(ids[1:])
        logits = model(inputs)
        log_probs = nn.log_softmax(logits.astype(mx.float32), axis=-1)
        picked = mx.take_along_axis(log_probs, targets[None, :, None], axis=-1)
        total += float(-mx.sum(picked).item())
        tokens += len(ids) - 1
    if tokens == 0:
        raise ValueError("The held-out texts are too short to score a next token.")
    return total / tokens, tokens


def load_for_score(model_path, adapter_path, tokenizer=None):
    from mlx_lm import load

    kwargs = {"adapter_path": str(adapter_path)} if adapter_path else {}
    return load(str(model_path), tokenizer_config={"trust_remote_code": False}, **kwargs)


def write_adapter(directory, tensors, source_config, rank):
    import shutil

    import mlx.core as mx

    output = Path(directory)
    if output.exists():
        raise ValueError("The merge output folder already exists: %s" % output)
    output.mkdir(parents=True)
    try:
        mx.save_safetensors(
            str(output / "adapters.safetensors"), {name: mx.array(value) for name, value in tensors.items()}
        )
    except Exception:
        shutil.rmtree(output, ignore_errors=True)
        raise
    config = dict(source_config)
    config["fine_tune_type"] = "lora"
    config["lora_parameters"] = {"rank": rank, "scale": 1.0, "dropout": 0.0}
    config.pop("dt_lora", None)
    (output / "adapter_config.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    return config


def _path(value, field):
    path = Path(str(value))
    if not path.is_absolute():
        raise ValueError("%s must be an absolute path." % field)
    return path


def run(config_path, emit):
    """Run one merge job and emit its progress; used by ``orvlet_train.py merge-shared-basis``."""
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    model_path = _path(config["modelPath"], "modelPath")
    output = _path(config["outputDirectory"], "outputDirectory")
    if output.exists():
        raise ValueError("The merge output folder already exists: %s" % output)
    entries = config.get("adapters")
    if not isinstance(entries, list) or len(entries) < 2:
        raise ValueError("adapters must list at least two adapters.")
    max_sequence_length = int(config.get("maxSequenceLength", 256))
    if not 2 <= max_sequence_length <= 32768:
        raise ValueError("maxSequenceLength must be between 2 and 32768.")
    adapters = []
    held_out = []
    for index, entry in enumerate(entries):
        if not isinstance(entry, dict) or "path" not in entry or "heldOut" not in entry:
            raise ValueError("adapter %d needs path and heldOut." % (index + 1))
        adapter_path = _path(entry["path"], "adapter path")
        adapter = load_adapter(adapter_path)
        adapter["name"] = str(entry.get("name") or adapter["name"])
        texts = held_out_texts(_path(entry["heldOut"], "heldOut"))
        adapters.append(adapter)
        held_out.append({"name": adapter["name"], "path": adapter_path, "heldOut": str(entry["heldOut"]), "texts": texts})
    shared_rank = config.get("sharedRank")
    if shared_rank is None:
        shared_rank = int(adapters[0]["tensors"][next(name for name in adapters[0]["tensors"] if name.endswith(".lora_a"))].shape[1])
    merged, stats = merge_tensors(adapters, shared_rank)
    emit("merged", adapterCount=len(adapters), **stats)
    write_adapter(output, merged, adapters[0].get("config", {}), stats["sharedRank"])

    base_model, tokenizer = load_for_score(model_path, None)
    tasks = []
    try:
        base_scores = {}
        base_tokens = {}
        for task in held_out:
            base_scores[task["name"]], base_tokens[task["name"]] = next_token_nll(
                base_model, tokenizer, task["texts"], max_sequence_length
            )
        del base_model
        individual = {}
        for task in held_out:
            model, _ = load_for_score(model_path, task["path"])
            try:
                individual[task["name"]] = next_token_nll(model, tokenizer, task["texts"], max_sequence_length)[0]
            finally:
                del model
        merged_model, _ = load_for_score(model_path, output)
        try:
            merged_scores = {
                task["name"]: next_token_nll(merged_model, tokenizer, task["texts"], max_sequence_length)[0]
                for task in held_out
            }
        finally:
            del merged_model
        for task in held_out:
            name = task["name"]
            base_loss = base_scores[name]
            individual_loss = individual[name]
            merged_loss = merged_scores[name]
            value = retention(base_loss, individual_loss, merged_loss)
            tasks.append(
                {
                    "name": name,
                    "heldOut": task["heldOut"],
                    "examples": len(task["texts"]),
                    "tokens": base_tokens[name],
                    "baseLoss": base_loss,
                    "individualLoss": individual_loss,
                    "mergedLoss": merged_loss,
                    "retention": value,
                }
            )
            emit("retention", task=name, baseLoss=base_loss, individualLoss=individual_loss, mergedLoss=merged_loss, retention=value)
    finally:
        import mlx.core as mx

        mx.clear_cache()
    defined = [task["retention"] for task in tasks if task["retention"] is not None]
    report = {
        "format": REPORT_FORMAT,
        "version": 1,
        "baseModel": str(model_path),
        "adapterCount": len(adapters),
        "sharedRank": stats["sharedRank"],
        "totalRank": stats["totalRank"],
        "modules": stats["modules"],
        "retainedEnergy": stats["retainedEnergy"],
        "maxSequenceLength": max_sequence_length,
        "tasks": tasks,
        "meanRetention": sum(defined) / len(defined) if defined else None,
    }
    report_path = Path(config.get("reportPath") or (output / "merge-report.json"))
    if not report_path.is_absolute():
        raise ValueError("reportPath must be an absolute path.")
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    emit("completed", outputDirectory=str(output), reportPath=str(report_path), meanRetention=report["meanRetention"])
    return report
