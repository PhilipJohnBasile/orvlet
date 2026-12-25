# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Structured pruning with recovery and quality gates (specs/structured-pruning-row1561.md).

Runs inside the optional Python add-on (mlx-lm, numpy). It reads a local, unquantized Hugging Face
format decoder model, removes whole structural units according to a declared policy (MLP
intermediate neurons, grouped-query KV groups with their query heads, whole decoder layers),
optionally recovers quality by distilling from the original model, reloads the written artifact and
measures held-out loss, memory and latency against the original. It never touches the network and
never promotes anything: it writes a staged folder and a result file; Main decides promotion.
"""

import gc
import hashlib
import json
import math
import os
import shutil
import statistics

SUPPORTED_MODEL_TYPES = ("llama", "qwen2", "qwen3", "mistral")
SHARD_BYTES = 4 << 30
LAYER_TENSORS = (
    "self_attn.q_proj.weight",
    "self_attn.k_proj.weight",
    "self_attn.v_proj.weight",
    "self_attn.o_proj.weight",
    "self_attn.q_proj.bias",
    "self_attn.k_proj.bias",
    "self_attn.v_proj.bias",
    "self_attn.q_norm.weight",
    "self_attn.k_norm.weight",
    "mlp.gate_proj.weight",
    "mlp.up_proj.weight",
    "mlp.down_proj.weight",
    "input_layernorm.weight",
    "post_attention_layernorm.weight",
)
TOKENIZER_FILES = (
    "tokenizer.json",
    "tokenizer.model",
    "tokenizer_config.json",
    "special_tokens_map.json",
    "vocab.json",
    "merges.txt",
    "added_tokens.json",
    "chat_template.jinja",
    "generation_config.json",
)


class PruningRejected(Exception):
    """The request or model cannot be pruned by this policy; carries a stable code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


ROOT_METADATA = (".orvlet-model.json", ".orvlet-structured-pruning.json")


def tree_hash(directory):
    """Model folder digest identical to Main's `hashTrainingModelDirectory` (trainingEvidenceFiles.ts).

    Main verifies the worker's measured output by recomputing this value, so the two algorithms must
    stay byte-for-byte equal: version prefix, entries sorted by name, directories and files
    recorded with their relative path (files also with size and content SHA-256), root-level model
    metadata and evaluation sidecars skipped, symbolic links and special files refused."""
    import re

    report = re.compile(r"^\.orvlet-training-evaluation-[0-9a-f-]{36}\.json$")
    digest = hashlib.sha256()
    digest.update(b"orvlet-mlx-model-tree-v1\0")
    count = 0

    def visit(path, relative_directory):
        nonlocal count
        for name in sorted(os.listdir(path)):
            if not relative_directory and (name in ROOT_METADATA or report.match(name)):
                continue
            full = os.path.join(path, name)
            relative = "%s/%s" % (relative_directory, name) if relative_directory else name
            info = os.lstat(full)
            if os.path.islink(full):
                raise PruningRejected("unsupported-format", "The model tree contains a symbolic link.")
            if os.path.isdir(full):
                digest.update(("directory\0%s\0" % relative).encode("utf-8"))
                visit(full, relative)
                continue
            if not os.path.isfile(full):
                raise PruningRejected("unsupported-format", "The model tree contains a special file.")
            digest.update(("file\0%s\0%d\0" % (relative, info.st_size)).encode("utf-8"))
            digest.update(sha256_file(full).encode("ascii"))
            digest.update(b"\0")
            count += 1

    visit(directory, "")
    return digest.hexdigest(), count


def read_license(directory):
    readme = os.path.join(directory, "README.md")
    if os.path.isfile(readme):
        with open(readme, "r", encoding="utf-8", errors="replace") as handle:
            head = handle.read(8192)
        if head.startswith("---"):
            end = head.find("\n---", 3)
            for line in head[3:end if end > 0 else len(head)].splitlines():
                if line.lower().startswith("license:"):
                    value = line.split(":", 1)[1].strip().strip("'\"")
                    if value:
                        return value
    return None


def validate_policy(policy):
    mlp = policy.get("mlp")
    attention = policy.get("attention")
    layers = policy.get("layers")
    experts = policy.get("experts")
    if mlp is None and attention is None and layers is None and experts is None:
        raise PruningRejected("policy-empty", "The policy removes nothing.")
    if experts is not None:
        if mlp is not None or attention is not None or layers is not None:
            raise PruningRejected("policy-invalid", "experts cannot be combined with mlp, attention or layers in one job.")
        fraction = experts.get("removeFraction")
        if not isinstance(fraction, (int, float)) or isinstance(fraction, bool) or not (0.0 < fraction < 0.5):
            raise PruningRejected("policy-invalid", "experts.removeFraction must be greater than 0 and less than 0.5.")
        facets = experts.get("protectedFacets", [])
        if not isinstance(facets, list) or any(not isinstance(f, str) or not FACET_RE.match(f) for f in facets) or len(set(facets)) != len(facets):
            raise PruningRejected("policy-invalid", "experts.protectedFacets must be distinct short names.")
        keep = experts.get("minKeepPerProtectedFacet", 8)
        if not isinstance(keep, int) or isinstance(keep, bool) or not (0 <= keep <= 256):
            raise PruningRejected("policy-invalid", "experts.minKeepPerProtectedFacet must be an integer in 0..256.")
    if mlp is not None:
        keep = mlp.get("keepFraction")
        if not isinstance(keep, (int, float)) or isinstance(keep, bool) or not (0.0 < keep < 1.0):
            raise PruningRejected("policy-invalid", "mlp.keepFraction must be greater than 0 and less than 1.")
    if attention is not None:
        count = attention.get("removeKvGroups")
        if not isinstance(count, int) or isinstance(count, bool) or count < 1:
            raise PruningRejected("policy-invalid", "attention.removeKvGroups must be a positive integer.")
    if layers is not None:
        remove = layers.get("remove")
        if not isinstance(remove, list) or not remove or any(not isinstance(i, int) or isinstance(i, bool) or i < 0 for i in remove):
            raise PruningRejected("policy-invalid", "layers.remove must be a non-empty list of layer indices.")
        if len(set(remove)) != len(remove):
            raise PruningRejected("policy-invalid", "layers.remove contains a duplicate index.")
    if policy.get("importance", "magnitude") not in ("magnitude", "activation"):
        raise PruningRejected("policy-invalid", "importance must be magnitude or activation.")
    floor = policy.get("qualityFloor", {})
    ratio = floor.get("maxLossRatio")
    if not isinstance(ratio, (int, float)) or isinstance(ratio, bool) or not (1.0 <= ratio <= 100.0):
        raise PruningRejected("policy-invalid", "qualityFloor.maxLossRatio is required and must be between 1 and 100.")
    recovery = policy.get("recovery", {"mode": "none"})
    if recovery.get("mode") not in ("none", "distill", "adopt"):
        raise PruningRejected("policy-invalid", "recovery.mode must be none, distill or adopt.")
    if recovery["mode"] == "distill":
        for key, low, high in (("steps", 1, 5000), ("batchSize", 1, 16), ("maxSequenceLength", 8, 2048)):
            value = recovery.get(key)
            if not isinstance(value, int) or isinstance(value, bool) or not (low <= value <= high):
                raise PruningRejected("policy-invalid", "recovery.%s must be an integer in %d..%d." % (key, low, high))
        lr = recovery.get("learningRate")
        if not isinstance(lr, (int, float)) or isinstance(lr, bool) or not (0 < lr <= 0.01):
            raise PruningRejected("policy-invalid", "recovery.learningRate must be in (0, 0.01].")


def plan_structure(config, tensor_names, policy):
    """Pure structural checks and the resulting dimensions. Raises PruningRejected."""
    validate_policy(policy)
    model_type = config.get("model_type")
    if policy.get("experts") is not None:
        return plan_experts(config, tensor_names, policy)
    if model_type not in SUPPORTED_MODEL_TYPES:
        raise PruningRejected("unsupported-architecture", "model_type %r is not a supported dense decoder (%s)." % (model_type, ", ".join(SUPPORTED_MODEL_TYPES)))
    if "quantization" in config or "quantization_config" in config:
        raise PruningRejected("unsupported-quantized", "Quantized weights are packed; prune an unquantized checkpoint.")
    for key in ("num_local_experts", "num_experts", "n_routed_experts", "moe_intermediate_size"):
        if config.get(key):
            raise PruningRejected("unsupported-architecture", "Mixture-of-experts models are not structured-pruned here (%s)." % key)
    n_layers = config.get("num_hidden_layers")
    n_heads = config.get("num_attention_heads")
    n_kv = config.get("num_key_value_heads", n_heads)
    hidden = config.get("hidden_size")
    inter = config.get("intermediate_size")
    if not all(isinstance(v, int) and v > 0 for v in (n_layers, n_heads, n_kv, hidden, inter)):
        raise PruningRejected("unsupported-architecture", "The model config lacks integer layer/head/hidden/intermediate sizes.")
    if n_heads % n_kv != 0:
        raise PruningRejected("unsupported-architecture", "num_attention_heads is not a multiple of num_key_value_heads.")
    if config.get("layer_types") or config.get("sliding_window_pattern"):
        raise PruningRejected("unsupported-layer-pattern", "Models with per-layer attention patterns cannot drop layers or heads safely.")
    head_dim = config.get("head_dim") or hidden // n_heads
    layer_prefix = "model.layers."
    seen = {}
    extra = []
    for name in tensor_names:
        if name.startswith(layer_prefix):
            rest = name[len(layer_prefix):]
            index, _, suffix = rest.partition(".")
            if not index.isdigit() or suffix not in LAYER_TENSORS:
                raise PruningRejected("unsupported-tensor", "Tensor %s is outside the supported structural set." % name)
            seen.setdefault(int(index), set()).add(suffix)
        elif name in ("model.embed_tokens.weight", "model.norm.weight", "lm_head.weight"):
            extra.append(name)
        else:
            raise PruningRejected("unsupported-tensor", "Tensor %s is outside the supported structural set." % name)
    if sorted(seen) != list(range(n_layers)):
        raise PruningRejected("unsupported-tensor", "Layer tensors do not match num_hidden_layers=%d." % n_layers)
    has_bias = any(s.endswith("_proj.bias") for s in seen[0])
    kept_layers = list(range(n_layers))
    if policy.get("layers"):
        remove = policy["layers"]["remove"]
        if any(i >= n_layers for i in remove):
            raise PruningRejected("policy-out-of-range", "layers.remove names a layer index outside 0..%d." % (n_layers - 1))
        kept_layers = [i for i in kept_layers if i not in set(remove)]
        if len(kept_layers) < 1:
            raise PruningRejected("policy-out-of-range", "At least one decoder layer must remain.")
    new_kv = n_kv
    if policy.get("attention"):
        remove_groups = policy["attention"]["removeKvGroups"]
        if remove_groups >= n_kv:
            raise PruningRejected("policy-out-of-range", "attention.removeKvGroups=%d would leave no KV group (model has %d)." % (remove_groups, n_kv))
        new_kv = n_kv - remove_groups
    group = n_heads // n_kv
    new_heads = new_kv * group
    new_inter = inter
    if policy.get("mlp"):
        multiple = int(policy["mlp"].get("multipleOf", 8))
        if multiple < 1 or multiple > 256:
            raise PruningRejected("policy-invalid", "mlp.multipleOf must be in 1..256.")
        new_inter = max(multiple, int(math.ceil(inter * policy["mlp"]["keepFraction"] / multiple) * multiple))
        if new_inter >= inter:
            raise PruningRejected("policy-out-of-range", "mlp.keepFraction removes no neurons after rounding to a multiple of %d." % multiple)
    return {
        "modelType": model_type,
        "layers": {"before": n_layers, "after": len(kept_layers), "kept": kept_layers},
        "attentionHeads": {"before": n_heads, "after": new_heads},
        "kvHeads": {"before": n_kv, "after": new_kv},
        "headDim": head_dim,
        "intermediate": {"before": inter, "after": new_inter},
        "hasAttentionBias": has_bias,
        "hidden": hidden,
        "groupSize": group,
    }


# ── Routed-expert (REAP) pruning (row 1709) ─────────────────────────────────────────────────────
# Planning (`build_reap_plan`), the expert-axis tensor rule and the REAP saliency criterion are ported
# from hy3-demolition-mlx (src/hy3_reap.py, scripts/04_stream_calibrate_hy3_mlx.py and
# scripts/05_apply_reap_prune_hy3_mlx.py), MIT License, Copyright (c) 2026 Philip John Basile.
# Reused in Orvlet under the Apache License 2.0 with the owner's authorization of 2026-10-24.
# Modified for Orvlet: one generic probe on the stacked `switch_mlp` instead of per-architecture
# forward copies, vectorized accumulation, stable refusal codes and an exact layer-coverage check.

import re as _re

MOE_MODEL_TYPES = ("qwen3_moe", "olmoe")
FACET_RE = _re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
_MOE_LAYER_TENSOR = _re.compile(
    r"^model\.layers\.(\d+)\.("
    r"self_attn\.(?:q|k|v|o)_proj\.(?:weight|scales|biases|bias)"
    r"|self_attn\.(?:q|k)_norm\.weight"
    r"|input_layernorm\.weight|post_attention_layernorm\.weight"
    r"|mlp\.gate\.(?:weight|scales|biases)"
    r"|mlp\.switch_mlp\.(?:gate|up|down)_proj\.(?:weight|scales|biases)"
    r"|mlp\.experts\.\d+\.(?:gate|up|down)_proj\.(?:weight|scales|biases)"
    r"|mlp\.(?:gate|up|down)_proj\.(?:weight|scales|biases)"
    r")$"
)
_PER_EXPERT = _re.compile(r"^(model\.layers\.\d+\.mlp\.experts\.)(\d+)(\..+)$")
_MOE_TOP_TENSORS = _re.compile(r"^(?:model\.embed_tokens\.(?:weight|scales|biases)|model\.norm\.weight|lm_head\.(?:weight|scales|biases))$")


def is_expert_axis_tensor(key, shape, old_num_experts):
    """A tensor whose leading axis is the routed-expert axis (ported from hy3_reap.py)."""
    if not shape or shape[0] != old_num_experts:
        return False
    return ".mlp.switch_mlp." in key or ".mlp.gate." in key


def plan_experts(config, tensor_names, policy):
    """Structural checks for the experts policy on a stacked MLX MoE checkpoint."""
    model_type = config.get("model_type")
    if model_type not in MOE_MODEL_TYPES:
        raise PruningRejected("unsupported-architecture", "Expert pruning supports model_type %s, not %r." % (", ".join(MOE_MODEL_TYPES), model_type))
    quantization = config.get("quantization") or config.get("quantization_config")
    if quantization is not None:
        mode = str((quantization or {}).get("mode", "affine")).lower() if isinstance(quantization, dict) else "?"
        if mode != "affine":
            raise PruningRejected("unsupported-quantized", "Only unquantized or MLX affine-quantized sources can drop experts.")
    n_experts = config.get("num_experts")
    top_k = config.get("num_experts_per_tok")
    n_layers = config.get("num_hidden_layers")
    if not all(isinstance(v, int) and v > 0 for v in (n_experts, top_k, n_layers)):
        raise PruningRejected("unsupported-architecture", "The config lacks integer num_experts, num_experts_per_tok and num_hidden_layers.")
    moe_layers = set()
    layers_seen = set()
    per_expert = {}
    stacked = set()
    for name in tensor_names:
        match = _MOE_LAYER_TENSOR.match(name)
        if match:
            layer = int(match.group(1))
            layers_seen.add(layer)
            suffix = match.group(2)
            if suffix.startswith("mlp.switch_mlp."):
                moe_layers.add(layer)
                stacked.add(layer)
            elif suffix.startswith("mlp.experts."):
                moe_layers.add(layer)
                per_expert.setdefault(layer, set()).add(int(suffix.split(".")[2]))
        elif not _MOE_TOP_TENSORS.match(name):
            raise PruningRejected("unsupported-tensor", "Tensor %s is outside the supported mixture-of-experts set." % name)
    if stacked & set(per_expert):
        raise PruningRejected("unsupported-tensor", "A layer mixes stacked and per-expert tensors.")
    for layer, indices in per_expert.items():
        if indices != set(range(n_experts)):
            raise PruningRejected("unsupported-tensor", "Layer %d holds experts %s, not 0..%d." % (layer, sorted(indices)[:4], n_experts - 1))
    if sorted(layers_seen) != list(range(n_layers)):
        raise PruningRejected("unsupported-tensor", "Layer tensors do not match num_hidden_layers=%d." % n_layers)
    if not moe_layers:
        raise PruningRejected("unsupported-architecture", "The checkpoint has no stacked routed-expert layers.")
    fraction = policy["experts"]["removeFraction"]
    keep = max(1, round(n_experts * (1.0 - fraction)))
    if keep >= n_experts:
        raise PruningRejected("policy-out-of-range", "experts.removeFraction removes no expert of %d." % n_experts)
    if keep < top_k:
        raise PruningRejected("policy-out-of-range", "Keeping %d experts leaves fewer than num_experts_per_tok=%d." % (keep, top_k))
    hidden = config.get("hidden_size")
    heads = config.get("num_attention_heads")
    kv = config.get("num_key_value_heads", heads)
    inter = config.get("moe_intermediate_size") or config.get("intermediate_size")
    return {
        "modelType": model_type,
        "layers": {"before": n_layers, "after": n_layers, "kept": list(range(n_layers))},
        "attentionHeads": {"before": heads, "after": heads},
        "kvHeads": {"before": kv, "after": kv},
        "headDim": config.get("head_dim") or hidden // heads,
        "intermediate": {"before": inter, "after": inter},
        "experts": {"before": n_experts, "after": keep, "moeLayers": sorted(moe_layers), "topK": top_k, "layout": "per-expert" if per_expert else "stacked"},
        "quantized": quantization is not None,
    }


def _zero_bucket(n):
    return {"counts": [0] * n, "score_sum": [0.0] * n, "reap_sum": [0.0] * n}


def collect_reap_saliency(source_directory, rows, max_length, n_experts):
    """REAP saliency over the calibration rows: per layer and facet, routed counts, router-weight sums
    and sums of g_j(x)·‖f_j(x)‖₂ (ported criterion; one probe around each block's `switch_mlp`)."""
    import mlx.core as mx
    import mlx.nn as nn
    from mlx_lm import load

    model, tokenizer = load(source_directory)
    totals = {}
    active = {"facet": "default"}

    class Probe(nn.Module):
        def __init__(self, inner, block, layer):
            super().__init__()
            self.inner = inner
            self.block = block
            self.layer = layer

        def __call__(self, x, indices):
            y = self.inner(x, indices)
            gates = mx.softmax(self.block.gate(x).astype(mx.float32), axis=-1, precise=True)
            scores = mx.take_along_axis(gates, indices, axis=-1)
            if getattr(self.block, "norm_topk_prob", False):
                scores = scores / mx.sum(scores, axis=-1, keepdims=True)
            norms = mx.linalg.norm(y.astype(mx.float32), axis=-1)
            flat = indices.reshape(-1)
            counts = mx.zeros((n_experts,), dtype=mx.float32).at[flat].add(1.0)
            score_sum = mx.zeros((n_experts,), dtype=mx.float32).at[flat].add(scores.reshape(-1))
            reap_sum = mx.zeros((n_experts,), dtype=mx.float32).at[flat].add((scores * norms).reshape(-1))
            mx.eval(counts, score_sum, reap_sum)
            for key in (("all", self.layer), (active["facet"], self.layer)):
                previous = totals.get(key)
                totals[key] = (counts, score_sum, reap_sum) if previous is None else tuple(a + b for a, b in zip(previous, (counts, score_sum, reap_sum)))
                mx.eval(*totals[key])
            return y

    layers = model.layers if hasattr(model, "layers") else model.model.layers
    probed = []
    for index, layer in enumerate(layers):
        block = getattr(layer, "mlp", None)
        if block is not None and hasattr(block, "switch_mlp") and hasattr(block, "gate"):
            block.switch_mlp = Probe(block.switch_mlp, block, index)
            probed.append(index)
    used = 0
    for row in rows:
        ids = row_tokens(row, tokenizer, max_length)
        if ids is None:
            continue
        facet = row.get("facet", "default")
        if not isinstance(facet, str) or not FACET_RE.match(facet):
            raise PruningRejected("data-invalid", "A calibration row's facet must be a short name.")
        active["facet"] = facet
        mx.eval(model(mx.array([ids])))
        used += 1
    # Each probe references its block, which references the probe: restore the blocks so the model
    # is freed now rather than by a later garbage collection in the middle of a memory measurement.
    for index in probed:
        block = layers[index].mlp
        block.switch_mlp = block.switch_mlp.inner
    del model, layers, block
    gc.collect()
    mx.clear_cache()
    if used == 0:
        raise PruningRejected("data-invalid", "The calibration split has no usable rows.")

    def bucket(key):
        counts, score_sum, reap_sum = totals[key]
        return {"counts": [int(round(v)) for v in counts.tolist()], "score_sum": [round(v, 6) for v in score_sum.tolist()], "reap_sum": [round(v, 6) for v in reap_sum.tolist()]}

    result = {"criterion": "reap_sum = sum over routed tokens of g_j(x)*||f_j(x)||_2; REAP mean = reap_sum / counts (arXiv:2510.13999)", "rowsUsed": used, "layers": {}}
    for layer in probed:
        entry = bucket(("all", layer)) if ("all", layer) in totals else _zero_bucket(n_experts)
        entry["facets"] = {facet: bucket((facet, layer)) for (facet, index) in sorted(totals) if index == layer and facet != "all"}
        result["layers"][str(layer)] = entry
    return result


def _ranking_scores(data):
    """REAP mean when recorded; router-weight sum otherwise (ported from hy3_reap.py)."""
    reap = data.get("reap_sum")
    counts = data.get("counts")
    if reap and counts:
        return [r / c if c else 0.0 for r, c in zip(reap, counts)]
    return data.get("score_sum") or counts


def build_reap_plan(saliency, n_experts, keep_count, moe_layers, protected_facets, min_keep):
    """Per-layer kept experts: protected-facet experts first, then the global REAP ranking (ported)."""
    layer_scores = saliency.get("layers", {})
    if sorted(int(k) for k in layer_scores) != sorted(moe_layers):
        raise PruningRejected("data-invalid", "Saliency covers layers %s but the checkpoint's routed-expert layers are %s." % (sorted(int(k) for k in layer_scores), sorted(moe_layers)))
    missing = [f for f in protected_facets if not any(f in entry.get("facets", {}) for entry in layer_scores.values())]
    if missing:
        raise PruningRejected("data-invalid", "No calibration row carries the protected facet(s): %s." % ", ".join(sorted(missing)))
    plan = []
    for key in sorted(layer_scores, key=int):
        data = layer_scores[key]
        scores = _ranking_scores(data)
        ranked = sorted(range(len(scores)), key=lambda i: (-float(scores[i]), i))
        protected = {}
        protected_set = set()
        for facet in protected_facets:
            facet_data = data.get("facets", {}).get(facet)
            if not facet_data:
                continue
            values = _ranking_scores(facet_data)
            counts = facet_data.get("counts") or [0] * len(values)
            take = min(min_keep, sum(1 for c in counts if c > 0))
            chosen = sorted(sorted(range(len(values)), key=lambda i: (-float(values[i]), i))[:take])
            protected[facet] = chosen
            protected_set.update(chosen)
        if len(protected_set) > keep_count:
            raise PruningRejected("policy-out-of-range", "Layer %s protects %d experts, more than the %d it keeps." % (key, len(protected_set), keep_count))
        keep = set(protected_set)
        for index in ranked:
            if len(keep) >= keep_count:
                break
            keep.add(index)
        plan.append({"layer": int(key), "keep": sorted(keep), "drop": [i for i in range(n_experts) if i not in keep], "protected": protected})
    return plan


def prune_experts(weights, plan, layer_plans):
    import mlx.core as mx

    old = plan["experts"]["before"]
    by_layer = {entry["layer"]: entry for entry in layer_plans}
    out = {}
    sliced = 0
    for name, value in weights.items():
        match = _re.match(r"^model\.layers\.(\d+)\.", name)
        entry = by_layer.get(int(match.group(1))) if match else None
        per_expert = _PER_EXPERT.match(name) if entry is not None else None
        if per_expert:
            # Per-expert layout: drop removed experts' tensors and renumber the kept ones 0..k-1.
            index = int(per_expert.group(2))
            if index in entry["keep"]:
                out[per_expert.group(1) + str(entry["keep"].index(index)) + per_expert.group(3)] = value
            continue
        if entry is not None and is_expert_axis_tensor(name, tuple(value.shape), old):
            value = mx.take(value, mx.array(entry["keep"], dtype=mx.int32), axis=0)
            sliced += 1
        out[name] = value
    first = layer_plans[0]["layer"]
    expected = len(by_layer) * len([n for n in weights if n.startswith("model.layers.%d." % first) and not _PER_EXPERT.match(n) and is_expert_axis_tensor(n, tuple(weights[n].shape), old)])
    if sliced != expected:
        raise PruningRejected("unsupported-tensor", "Sliced %d expert-axis tensors, expected %d; the layers differ in layout." % (sliced, expected))
    return out


def new_expert_config(config, plan, layer_plans, policy):
    updated = dict(config)
    updated["num_experts"] = plan["experts"]["after"]
    experts = policy["experts"]
    updated["orvlet_reap"] = {
        "removeFraction": experts["removeFraction"],
        "oldNumExperts": plan["experts"]["before"],
        "newNumExperts": plan["experts"]["after"],
        "protectedFacets": experts.get("protectedFacets", []),
        "minKeepPerProtectedFacet": experts.get("minKeepPerProtectedFacet", 8),
        "layers": [{"layer": e["layer"], "keep": e["keep"]} for e in layer_plans],
    }
    return updated


def load_raw_weights(directory):
    import mlx.core as mx

    index_path = os.path.join(directory, "model.safetensors.index.json")
    files = []
    if os.path.isfile(index_path):
        with open(index_path, "r", encoding="utf-8") as handle:
            files = sorted(set(json.load(handle)["weight_map"].values()))
    else:
        files = [name for name in sorted(os.listdir(directory)) if name.endswith(".safetensors")]
    if not files:
        raise PruningRejected("unsupported-format", "No safetensors weights were found.")
    weights = {}
    for name in files:
        weights.update(mx.load(os.path.join(directory, name)))
    return weights


def read_rows(path, limit=None):
    rows = []
    with open(path, "r", encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except (ValueError, RecursionError):
                raise PruningRejected("data-invalid", "Line %d of %s is not valid JSON." % (number, os.path.basename(path)))
            if not isinstance(row, dict):
                raise PruningRejected("data-invalid", "Line %d of %s is not a JSON object." % (number, os.path.basename(path)))
            rows.append(row)
            if limit is not None and len(rows) >= limit:
                break
    return rows


def row_tokens(row, tokenizer, max_length):
    if isinstance(row.get("text"), str):
        ids = tokenizer.encode(row["text"])
    elif isinstance(row.get("messages"), list):
        ids = tokenizer.apply_chat_template(row["messages"], tokenize=True)
        if isinstance(ids, dict):
            ids = ids["input_ids"]
    elif isinstance(row.get("prompt"), str) and isinstance(row.get("completion"), str):
        ids = tokenizer.encode(row["prompt"] + row["completion"])
    else:
        raise PruningRejected("data-invalid", "Rows need text, messages or prompt/completion.")
    ids = list(ids)[:max_length]
    return ids if len(ids) >= 2 else None


def mean_loss(model, rows, tokenizer, max_length):
    import mlx.core as mx
    import mlx.nn as nn

    total, count, correct = 0.0, 0, 0
    for row in rows:
        ids = row_tokens(row, tokenizer, max_length)
        if ids is None:
            continue
        inputs = mx.array([ids[:-1]])
        targets = mx.array([ids[1:]])
        logits = model(inputs).astype(mx.float32)
        loss = nn.losses.cross_entropy(logits, targets, reduction="sum")
        hits = mx.sum(mx.argmax(logits, axis=-1) == targets)
        mx.eval(loss, hits)
        total += float(loss.item())
        correct += int(hits.item())
        count += len(ids) - 1
    if count == 0:
        raise PruningRejected("data-invalid", "The held-out split has no measurable tokens.")
    return total / count, count, correct / count


def tensor_bytes(weights):
    return int(sum(int(v.nbytes) for v in weights.values()))


def importance_scores(weights, kept_layers, plan, policy, activation_stats):
    """Returns per-layer (mlp neuron order, kv group order); highest importance first."""
    import mlx.core as mx

    scores = {}
    n_heads = plan["attentionHeads"]["before"]
    n_kv = plan["kvHeads"]["before"]
    head_dim = plan["headDim"]
    group = n_heads // n_kv
    for layer in kept_layers:
        base = "model.layers.%d." % layer
        entry = {}
        if policy.get("mlp"):
            gate = weights[base + "mlp.gate_proj.weight"].astype(mx.float32)
            up = weights[base + "mlp.up_proj.weight"].astype(mx.float32)
            down = weights[base + "mlp.down_proj.weight"].astype(mx.float32)
            down_norm = mx.sqrt(mx.sum(down * down, axis=0))
            if policy.get("importance") == "activation" and layer in activation_stats:
                score = activation_stats[layer] * down_norm
            else:
                score = mx.sqrt(mx.sum(gate * gate, axis=1)) * mx.sqrt(mx.sum(up * up, axis=1)) * down_norm
            mx.eval(score)
            entry["mlp"] = [int(i) for i in mx.argsort(-score).tolist()]
        if policy.get("attention"):
            q = weights[base + "self_attn.q_proj.weight"].astype(mx.float32)
            k = weights[base + "self_attn.k_proj.weight"].astype(mx.float32)
            v = weights[base + "self_attn.v_proj.weight"].astype(mx.float32)
            o = weights[base + "self_attn.o_proj.weight"].astype(mx.float32)
            group_scores = []
            for g in range(n_kv):
                qs = q[g * group * head_dim:(g + 1) * group * head_dim]
                ks = k[g * head_dim:(g + 1) * head_dim]
                vs = v[g * head_dim:(g + 1) * head_dim]
                os_ = o[:, g * group * head_dim:(g + 1) * group * head_dim]
                total = mx.sum(qs * qs) + mx.sum(ks * ks) + mx.sum(vs * vs) + mx.sum(os_ * os_)
                group_scores.append(float(total.item()))
            entry["kv"] = sorted(range(n_kv), key=lambda g: -group_scores[g])
        scores[layer] = entry
    return scores


def collect_activation_stats(source_directory, rows, max_length, kept_layers):
    """Mean |silu(gate x) * (up x)| per intermediate neuron over the calibration rows."""
    import mlx.core as mx
    import mlx.nn as nn
    from mlx_lm import load

    model, tokenizer = load(source_directory)
    stats = {}
    counts = {}

    class Probe(nn.Module):
        def __init__(self, inner, layer):
            super().__init__()
            self.inner = inner
            self.layer = layer

        def __call__(self, x):
            flat = mx.abs(x.astype(mx.float32)).reshape(-1, x.shape[-1])
            mx.eval(flat)
            summed = mx.sum(flat, axis=0)
            stats[self.layer] = stats.get(self.layer, 0) + summed
            counts[self.layer] = counts.get(self.layer, 0) + flat.shape[0]
            return self.inner(x)

    layers = model.layers if hasattr(model, "layers") else model.model.layers
    for index in kept_layers:
        layers[index].mlp.down_proj = Probe(layers[index].mlp.down_proj, index)
    for row in rows:
        ids = row_tokens(row, tokenizer, max_length)
        if ids is None:
            continue
        mx.eval(model(mx.array([ids[:-1]])))
    result = {layer: stats[layer] / max(1, counts[layer]) for layer in stats}
    for value in result.values():
        mx.eval(value)
    del model
    return result


def prune_weights(weights, plan, scores, policy):
    import mlx.core as mx

    n_heads = plan["attentionHeads"]["before"]
    n_kv = plan["kvHeads"]["before"]
    head_dim = plan["headDim"]
    group = plan["groupSize"]
    new_kv = plan["kvHeads"]["after"]
    new_inter = plan["intermediate"]["after"]
    kept = plan["layers"]["kept"]
    out = {}
    for name, value in weights.items():
        if not name.startswith("model.layers."):
            out[name] = value
    for new_index, layer in enumerate(kept):
        base = "model.layers.%d." % layer
        target = "model.layers.%d." % new_index
        entry = scores.get(layer, {})
        keep_groups = sorted(entry["kv"][:new_kv]) if "kv" in entry else list(range(n_kv))
        keep_neurons = sorted(entry["mlp"][:new_inter]) if "mlp" in entry else None
        for suffix in LAYER_TENSORS:
            tensor = weights.get(base + suffix)
            if tensor is None:
                continue
            if suffix.startswith("self_attn.q_proj"):
                idx = [h * head_dim + d for g in keep_groups for h in range(g * group, (g + 1) * group) for d in range(head_dim)]
                tensor = tensor[mx.array(idx)]
            elif suffix.startswith("self_attn.k_proj") or suffix.startswith("self_attn.v_proj"):
                idx = [g * head_dim + d for g in keep_groups for d in range(head_dim)]
                tensor = tensor[mx.array(idx)]
            elif suffix == "self_attn.o_proj.weight":
                idx = [h * head_dim + d for g in keep_groups for h in range(g * group, (g + 1) * group) for d in range(head_dim)]
                tensor = tensor[:, mx.array(idx)]
            elif suffix in ("mlp.gate_proj.weight", "mlp.up_proj.weight") and keep_neurons is not None:
                tensor = tensor[mx.array(keep_neurons)]
            elif suffix == "mlp.down_proj.weight" and keep_neurons is not None:
                tensor = tensor[:, mx.array(keep_neurons)]
            out[target + suffix] = tensor
    return out


def new_config(config, plan):
    updated = dict(config)
    updated["num_hidden_layers"] = plan["layers"]["after"]
    updated["num_attention_heads"] = plan["attentionHeads"]["after"]
    updated["num_key_value_heads"] = plan["kvHeads"]["after"]
    updated["intermediate_size"] = plan["intermediate"]["after"]
    updated["head_dim"] = plan["headDim"]
    return updated


def write_artifact(directory, source_directory, weights, config):
    import mlx.core as mx

    if os.path.exists(directory):
        shutil.rmtree(directory)
    os.makedirs(directory, mode=0o700)
    names = sorted(weights)
    shards, current, size = [], [], 0
    for name in names:
        nbytes = int(weights[name].nbytes)
        if current and size + nbytes > SHARD_BYTES:
            shards.append(current)
            current, size = [], 0
        current.append(name)
        size += nbytes
    shards.append(current)
    if len(shards) == 1:
        mx.eval([weights[n] for n in names])
        mx.save_safetensors(os.path.join(directory, "model.safetensors"), weights, metadata={"format": "mlx"})
    else:
        weight_map = {}
        for number, shard in enumerate(shards, 1):
            file = "model-%05d-of-%05d.safetensors" % (number, len(shards))
            part = {n: weights[n] for n in shard}
            mx.eval(list(part.values()))
            mx.save_safetensors(os.path.join(directory, file), part, metadata={"format": "mlx"})
            weight_map.update({n: file for n in shard})
        with open(os.path.join(directory, "model.safetensors.index.json"), "w", encoding="utf-8") as handle:
            json.dump({"metadata": {"total_size": sum(int(weights[n].nbytes) for n in names)}, "weight_map": weight_map}, handle, indent=2, sort_keys=True)
    with open(os.path.join(directory, "config.json"), "w", encoding="utf-8") as handle:
        json.dump(config, handle, indent=2, sort_keys=True)
    for name in os.listdir(source_directory):
        lowered = name.lower()
        if name in TOKENIZER_FILES or lowered.startswith("license") or name == "README.md" or lowered.startswith("notice"):
            source = os.path.join(source_directory, name)
            if os.path.isfile(source) and not os.path.islink(source):
                shutil.copyfile(source, os.path.join(directory, name))


def latency(model, tokenizer, prompt_tokens, new_tokens, repetitions):
    import mlx.core as mx
    from mlx_lm import stream_generate

    prompt = [(7 + 13 * i) % max(64, tokenizer.vocab_size - 1) + 1 for i in range(prompt_tokens)]
    prefill, decode = [], []
    for run in range(repetitions + 2):
        last = None
        for response in stream_generate(model, tokenizer, prompt=prompt, max_tokens=new_tokens):
            last = response
        if last is None:
            raise RuntimeError("generation produced no tokens")
        if run < 2:
            continue  # two warm-up generations
        prefill.append(float(last.prompt_tps))
        decode.append(float(last.generation_tps))
    return {
        "promptTokens": prompt_tokens,
        "newTokens": new_tokens,
        "repetitions": repetitions,
        "prefillTokensPerSecond": round(statistics.median(prefill), 3),
        "decodeTokensPerSecond": round(statistics.median(decode), 3),
        "prefillSamples": [round(v, 3) for v in prefill],
        "decodeSamples": [round(v, 3) for v in decode],
    }


def paired_latency(original_directory, pruned_directory, probe, rounds=7):
    """Alternates original and pruned generations in one process so machine load hits both alike."""
    import mlx.core as mx
    from mlx_lm import load, stream_generate

    original, tokenizer = load(original_directory)
    pruned, _ = load(pruned_directory)
    prompt = [(7 + 13 * i) % max(64, tokenizer.vocab_size - 1) + 1 for i in range(probe["promptTokens"])]
    samples = {"original": {"prefill": [], "decode": []}, "pruned": {"prefill": [], "decode": []}}

    def once(model, label, keep):
        last = None
        for response in stream_generate(model, tokenizer, prompt=prompt, max_tokens=probe["newTokens"]):
            last = response
        if keep and last is not None:
            samples[label]["prefill"].append(float(last.prompt_tps))
            samples[label]["decode"].append(float(last.generation_tps))

    for round_index in range(rounds + 2):
        keep = round_index >= 2
        once(original, "original", keep)
        once(pruned, "pruned", keep)
    del original, pruned
    mx.clear_cache()

    def med(values):
        return round(statistics.median(values), 3)

    return {
        "rounds": rounds,
        "originalPrefillTokensPerSecond": med(samples["original"]["prefill"]),
        "prunedPrefillTokensPerSecond": med(samples["pruned"]["prefill"]),
        "originalDecodeTokensPerSecond": med(samples["original"]["decode"]),
        "prunedDecodeTokensPerSecond": med(samples["pruned"]["decode"]),
        "samples": {k: {a: [round(x, 3) for x in b] for a, b in v.items()} for k, v in samples.items()},
    }


def greedy_ids(model, tokenizer, text, count):
    from mlx_lm import stream_generate

    ids = []
    for response in stream_generate(model, tokenizer, prompt=tokenizer.encode(text), max_tokens=count):
        ids.append(int(response.token))
    return ids


def measure(directory, rows, max_length, probe):
    import mlx.core as mx
    from mlx_lm import load

    gc.collect()
    mx.clear_cache()
    base_active = mx.get_active_memory()
    mx.reset_peak_memory()
    model, tokenizer = load(directory)
    mx.eval(model.parameters())
    weights_active = mx.get_active_memory() - base_active
    loss, tokens, top1 = mean_loss(model, rows, tokenizer, max_length)
    lat = latency(model, tokenizer, probe["promptTokens"], probe["newTokens"], probe["repetitions"])
    peak = mx.get_peak_memory() - base_active
    parameters = sum(v.size for _, v in __import__("mlx.utils", fromlist=["tree_flatten"]).tree_flatten(model.parameters()))
    greedy = greedy_ids(model, tokenizer, probe.get("greedyPrompt", "The capital of France is"), 16)
    result = {
        "loss": round(loss, 6),
        "perplexity": round(math.exp(min(loss, 50.0)), 4),
        "top1Accuracy": round(top1, 6),
        "tokens": tokens,
        "parameters": int(parameters),
        "weightMemoryBytes": int(weights_active),
        "peakMemoryBytes": int(peak),
        "latency": lat,
        "greedyTokenIds": greedy,
    }
    del model
    mx.clear_cache()
    return result


def distill(student_directory, teacher_directory, rows, recovery, emit, max_length):
    """Full-parameter distillation of the pruned student from the original (teacher) model."""
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten, tree_map
    from mlx_lm import load

    teacher, tokenizer = load(teacher_directory)
    student, _ = load(student_directory)
    student.freeze()
    student.unfreeze()
    original_dtype = None
    for _, value in tree_flatten(student.parameters()):
        original_dtype = value.dtype
        break
    student.update(tree_map(lambda p: p.astype(mx.float32), student.parameters()))
    optimizer = optim.AdamW(learning_rate=recovery["learningRate"], weight_decay=0.0, bias_correction=True)
    batch = recovery["batchSize"]
    limit = min(max_length, recovery["maxSequenceLength"])
    sequences = [ids for ids in (row_tokens(r, tokenizer, limit) for r in rows) if ids is not None]
    if not sequences:
        raise PruningRejected("data-invalid", "The recovery split has no usable rows.")

    def loss_fn(model, inputs, target_logprobs, mask):
        logits = model(inputs).astype(mx.float32)
        log_probs = logits - mx.logsumexp(logits, axis=-1, keepdims=True)
        teacher_probs = mx.exp(target_logprobs)
        kl = mx.sum(teacher_probs * (target_logprobs - log_probs), axis=-1)
        return mx.sum(kl * mask) / mx.maximum(mx.sum(mask), 1.0)

    grad_fn = nn.value_and_grad(student, loss_fn)
    first = last = None
    for step in range(recovery["steps"]):
        picks = [sequences[(step * batch + i) % len(sequences)] for i in range(batch)]
        width = max(len(p) for p in picks) - 1
        inputs = mx.array([p[:-1] + [0] * (width - (len(p) - 1)) for p in picks])
        mask = mx.array([[1.0] * (len(p) - 1) + [0.0] * (width - (len(p) - 1)) for p in picks])
        t_logits = teacher(inputs).astype(mx.float32)
        t_logprobs = t_logits - mx.logsumexp(t_logits, axis=-1, keepdims=True)
        loss, grads = grad_fn(student, inputs, t_logprobs, mask)
        optimizer.update(student, grads)
        mx.eval(student.parameters(), optimizer.state, loss)
        value = float(loss.item())
        first = value if first is None else first
        last = value
        if step % max(1, recovery["steps"] // 10) == 0 or step == recovery["steps"] - 1:
            emit("progress", step=step + 1, steps=recovery["steps"], distillLoss=round(value, 6))
    student.update(tree_map(lambda p: p.astype(original_dtype), student.parameters()))
    mx.eval(student.parameters())
    flat = dict(tree_flatten(student.parameters()))
    del teacher
    return flat, {"steps": recovery["steps"], "firstKl": round(first, 6), "lastKl": round(last, 6)}


def adopt_recovered(directory, pruned, pruned_config):
    """Accepts an externally recovered folder only when it is structurally identical to the pruned one."""
    import mlx.core as mx

    with open(os.path.join(directory, "config.json"), "r", encoding="utf-8") as handle:
        config = json.load(handle)
    for key in ("model_type", "num_hidden_layers", "num_attention_heads", "num_key_value_heads", "intermediate_size", "hidden_size", "head_dim", "vocab_size", "num_experts"):
        if config.get(key, pruned_config.get(key)) != pruned_config.get(key):
            raise PruningRejected("recovered-structure-mismatch", "Recovered config differs from the pruned structure at %s." % key)
    if "quantization" in config or "quantization_config" in config:
        raise PruningRejected("recovered-structure-mismatch", "The recovered folder is quantized; recover in the pruned dtype.")
    candidate = load_raw_weights(directory)
    if sorted(candidate.keys()) != sorted(pruned.keys()):
        raise PruningRejected("recovered-structure-mismatch", "Recovered tensor names differ from the pruned structure.")
    for name, value in pruned.items():
        other = candidate[name]
        if tuple(other.shape) != tuple(value.shape):
            raise PruningRejected("recovered-structure-mismatch", "Recovered tensor %s has shape %s, expected %s." % (name, tuple(other.shape), tuple(value.shape)))
        if other.dtype != value.dtype:
            candidate[name] = other.astype(value.dtype)
    digest, _ = tree_hash(directory)
    return candidate, digest


def prune_model(job, emit):
    import mlx.core as mx

    source = job["sourceDirectory"]
    output = job["outputDirectory"]
    policy = job["policy"]
    probe = job.get("latencyProbe") or {"promptTokens": 64, "newTokens": 48, "repetitions": 5}
    max_length = int(job.get("maxSequenceLength", 256))
    with open(os.path.join(source, "config.json"), "r", encoding="utf-8") as handle:
        config = json.load(handle)
    weights = load_raw_weights(source)
    plan = plan_structure(config, list(weights.keys()), policy)
    license_id = read_license(source)
    if not license_id:
        raise PruningRejected("license-undeclared", "The source model declares no license in its README front matter.")
    heldout_path = job["heldOutPath"]
    calibration_path = job.get("calibrationPath")
    heldout_rows = read_rows(heldout_path, job.get("maxHeldOutRows"))
    calibration_rows = read_rows(calibration_path, job.get("maxCalibrationRows")) if calibration_path else []
    held_set = {json.dumps(r, sort_keys=True) for r in read_rows(heldout_path)}
    for r in calibration_rows:
        if json.dumps(r, sort_keys=True) in held_set:
            raise PruningRejected("data-leak", "A calibration/recovery row also appears in the held-out split.")
    if plan.get("experts") is not None:
        if policy.get("recovery", {"mode": "none"}).get("mode") != "none":
            raise PruningRejected("policy-invalid", "Expert pruning measures the pruned model as written; recovery must be none.")
        if not calibration_rows:
            raise PruningRejected("data-invalid", "Expert pruning needs a calibration split to measure routed-expert saliency.")
    if policy.get("importance") == "activation" and not calibration_rows:
        raise PruningRejected("data-invalid", "Activation importance needs a calibration split.")
    if policy.get("recovery", {}).get("mode") == "distill" and not calibration_rows:
        raise PruningRejected("data-invalid", "Distillation recovery needs a calibration split.")

    source_hash, source_files = tree_hash(source)
    emit("stage", stage="baseline")
    baseline = measure(source, heldout_rows, max_length, probe)
    emit("stage", stage="prune")
    expert_summary = None
    if plan.get("experts") is not None:
        experts = policy["experts"]
        saliency = collect_reap_saliency(source, calibration_rows, max_length, plan["experts"]["before"])
        with open(os.path.join(output, "reap-saliency.json"), "w", encoding="utf-8") as handle:
            json.dump(saliency, handle, sort_keys=True)
        layer_plans = build_reap_plan(saliency, plan["experts"]["before"], plan["experts"]["after"], plan["experts"]["moeLayers"],
                                      experts.get("protectedFacets", []), experts.get("minKeepPerProtectedFacet", 8))
        pruned = prune_experts(weights, plan, layer_plans)
        pruned_config = new_expert_config(config, plan, layer_plans, policy)
        expert_summary = {
            "before": plan["experts"]["before"],
            "after": plan["experts"]["after"],
            "moeLayers": len(layer_plans),
            "protectedExperts": sum(len(set(i for chosen in e["protected"].values() for i in chosen)) for e in layer_plans),
            "saliencySHA256": sha256_file(os.path.join(output, "reap-saliency.json")),
        }
    else:
        stats = collect_activation_stats(source, calibration_rows, max_length, plan["layers"]["kept"]) if policy.get("importance") == "activation" else {}
        scores = importance_scores(weights, plan["layers"]["kept"], plan, policy, stats)
        pruned = prune_weights(weights, plan, scores, policy)
        pruned_config = new_config(config, plan)
    staged = os.path.join(output, "pruned")
    write_artifact(staged, source, pruned, pruned_config)
    del weights
    if expert_summary is not None:
        pruned = None  # Expert pruning has no adopt recovery; free the arrays before measuring.
    recovery_info = {"mode": "none"}
    recovery = policy.get("recovery", {"mode": "none"})
    pre_recovery = None
    if recovery["mode"] == "distill":
        emit("stage", stage="pre-recovery-measure")
        pre_recovery = measure(staged, heldout_rows, max_length, probe)
        emit("stage", stage="recover")
        recovered, details = distill(staged, source, calibration_rows, recovery, emit, max_length)
        write_artifact(staged, source, recovered, pruned_config)
        recovery_info = {"mode": "distill", **details, "learningRate": recovery["learningRate"], "batchSize": recovery["batchSize"], "maxSequenceLength": recovery["maxSequenceLength"], "teacher": "original"}
    if recovery["mode"] == "adopt":
        emit("stage", stage="adopt-recovered")
        recovered_dir = job.get("recoveredDirectory")
        if not recovered_dir:
            raise PruningRejected("data-invalid", "adopt recovery needs recoveredDirectory.")
        adopted, recovered_hash = adopt_recovered(recovered_dir, pruned, pruned_config)
        write_artifact(staged, source, adopted, pruned_config)
        recovery_info = {"mode": "adopt", "recoveredTreeSHA256": recovered_hash}
    emit("stage", stage="reload-measure")
    after = measure(staged, heldout_rows, max_length, probe)
    emit("stage", stage="paired-latency")
    paired = paired_latency(source, staged, probe)
    out_hash, out_files = tree_hash(staged)
    ratio = after["loss"] / baseline["loss"]
    floor = policy["qualityFloor"]["maxLossRatio"]
    accepted = ratio <= floor
    heldout_hash = sha256_file(heldout_path)
    result = {
        "version": 1,
        "kind": "orvlet.pruning-result",
        "decision": "accepted" if accepted else "rejected-quality-floor",
        "source": {"treeSHA256": source_hash, "files": source_files, "license": license_id, "modelType": plan["modelType"], "parameters": baseline["parameters"]},
        "output": {"treeSHA256": out_hash, "files": out_files, "directory": staged, "license": license_id},
        "structure": {**{k: plan[k] for k in ("layers", "attentionHeads", "kvHeads", "intermediate", "headDim")}, **({"experts": expert_summary} if expert_summary else {})},
        "policy": policy,
        "recovery": recovery_info,
        "heldOut": {"sha256": heldout_hash, "rows": len(heldout_rows), "tokens": baseline["tokens"]},
        "calibration": {"sha256": sha256_file(calibration_path), "rows": len(calibration_rows)} if calibration_path else None,
        "original": baseline,
        "prunedBeforeRecovery": pre_recovery,
        "pruned": after,
        "comparison": {
            "lossRatio": round(ratio, 6),
            "qualityFloorMaxLossRatio": floor,
            "parameterRatio": round(after["parameters"] / baseline["parameters"], 6),
            "weightMemoryRatio": round(after["weightMemoryBytes"] / max(1, baseline["weightMemoryBytes"]), 6),
            "decodeSpeedup": round(after["latency"]["decodeTokensPerSecond"] / max(1e-9, baseline["latency"]["decodeTokensPerSecond"]), 4),
            "prefillSpeedup": round(after["latency"]["prefillTokensPerSecond"] / max(1e-9, baseline["latency"]["prefillTokensPerSecond"]), 4),
            "pairedLatency": {
                **paired,
                "decodeSpeedup": round(paired["prunedDecodeTokensPerSecond"] / max(1e-9, paired["originalDecodeTokensPerSecond"]), 4),
                "prefillSpeedup": round(paired["prunedPrefillTokensPerSecond"] / max(1e-9, paired["originalPrefillTokensPerSecond"]), 4),
            },
        },
        "reloaded": True,
        "mlxVersion": getattr(mx, "__version__", None),
    }
    with open(os.path.join(output, "result.json"), "w", encoding="utf-8") as handle:
        json.dump(result, handle, indent=2, sort_keys=True)
    return result


def run(job_path, emit):
    with open(job_path, "r", encoding="utf-8") as handle:
        job = json.load(handle)
    os.makedirs(job["outputDirectory"], exist_ok=True, mode=0o700)
    try:
        result = prune_model(job, emit)
    except PruningRejected as rejection:
        refusal = {"version": 1, "kind": "orvlet.pruning-result", "decision": "rejected", "code": rejection.code, "message": str(rejection)}
        with open(os.path.join(job["outputDirectory"], "result.json"), "w", encoding="utf-8") as handle:
            json.dump(refusal, handle, indent=2, sort_keys=True)
        emit("completed", decision="rejected", code=rejection.code)
        return 0
    emit("completed", decision=result["decision"])
    return 0

