# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Per-tensor weight-space merge math and hybrid module-split merging (specs/model-merge-row2786.md).

Linear / "model soups": Wortsman et al. 2022. SLERP: Shoemake 1985. Task arithmetic: Ilharco et al. 2023.
TIES-Merging: Yadav et al. 2023. DARE: Yu et al. 2024. Model Stock: Jang et al. 2024.
Hybrid module-split merge: distinct early recurrent/GDN vs late full-attention/MLP merging with frozen
recurrent decay (``A_log``, ``dt_bias``, ``conv1d``) and ``mtp.*`` SHA-256 preservation.
Every per-tensor math function takes float32 arrays of one tensor and returns the float32 merged tensor.
"""

import hashlib
import re
import zlib

import numpy as np

METHODS = ("linear", "slerp", "task_arithmetic", "ties", "dare", "model_stock", "hybrid_module_split")
NEEDS_BASE = ("task_arithmetic", "ties", "dare", "model_stock")
WEIGHTED = ("linear", "task_arithmetic", "dare", "hybrid_module_split")
COSINE_LERP_THRESHOLD = 0.9995

_LAYER_INDEX_RE = re.compile(r"(?:^|\.)layers\.(\d+)\.")
_RECURRENT_TOKENS = ("linear_attn", "gated_delta", "gdn", "ssm", "mamba", "recurrent")
_LATE_ATTN_MLP_TOKENS = ("self_attn", "attention", "attn", "mlp", "feed_forward", "ffn")


class FrozenTensorTamperedError(ValueError):
    """Raised when a frozen hybrid decay or MTP tensor fails byte-for-byte SHA-256 verification."""


def linear(tensors, weights):
    total = float(sum(weights))
    if total <= 0.0:
        raise ValueError("Linear merge weights must have a positive sum.")
    return sum((w / total) * t for w, t in zip(weights, tensors)).astype(np.float32)


def slerp(a, b, t):
    """Spherical interpolation of the flattened tensors; plain lerp when they are almost parallel."""
    va, vb = a.ravel().astype(np.float64), b.ravel().astype(np.float64)
    na, nb = np.linalg.norm(va), np.linalg.norm(vb)
    if na == 0.0 or nb == 0.0:
        return ((1 - t) * a + t * b).astype(np.float32)
    cos = float(np.dot(va, vb) / (na * nb))
    if abs(cos) > COSINE_LERP_THRESHOLD:
        return ((1 - t) * a + t * b).astype(np.float32)
    omega = np.arccos(np.clip(cos, -1.0, 1.0))
    s = np.sin(omega)
    return ((np.sin((1 - t) * omega) / s) * a + (np.sin(t * omega) / s) * b).astype(np.float32)


def task_arithmetic(base, tensors, weights, scale):
    return (base + scale * sum(w * (t - base) for w, t in zip(weights, tensors))).astype(np.float32)


def _trim(vector, density):
    """Keep the ``density`` fraction of largest-magnitude entries (ties broken by the threshold), zero the rest."""
    flat = np.abs(vector).ravel()
    keep = max(1, int(round(density * flat.size)))
    if keep >= flat.size:
        return vector
    threshold = np.partition(flat, flat.size - keep)[flat.size - keep]
    return np.where(np.abs(vector) >= threshold, vector, 0.0).astype(np.float32)


def ties(base, tensors, density, scale):
    """Trim each task vector, elect a sign per entry by total mass, average the agreeing entries."""
    trimmed = np.stack([_trim(t - base, density) for t in tensors])
    elected = np.sign(trimmed.sum(axis=0))
    agree = (np.sign(trimmed) == elected) & (trimmed != 0)
    count = agree.sum(axis=0)
    merged = np.where(count > 0, (trimmed * agree).sum(axis=0) / np.maximum(count, 1), 0.0)
    return (base + scale * merged).astype(np.float32)


def dare(base, tensors, weights, drop, scale, seed, name):
    """Randomly drop ``drop`` of each task vector's entries, rescale survivors by 1/(1-drop), then sum."""
    if not 0.0 <= drop < 1.0:
        raise ValueError("DARE drop rate must be in [0, 1); got %s." % drop)
    rng = np.random.default_rng([seed, zlib.crc32(name.encode("utf-8"))])
    total = np.zeros_like(base, dtype=np.float32)
    for w, t in zip(weights, tensors):
        keep = rng.random(base.shape) >= drop
        total += w * np.where(keep, (t - base) / (1.0 - drop), 0.0)
    return (base + scale * total).astype(np.float32)


def model_stock(base, tensors):
    """Interpolate the fine-tuned average toward the pretrained weights by the task-vector angle.

    With N fine-tuned models and cos(theta) the mean pairwise cosine of their task vectors,
    t = N cos / (1 + (N - 1) cos) and the result is t * mean(w_i) + (1 - t) * w_0.
    """
    n = len(tensors)
    vectors = [(t - base).ravel().astype(np.float64) for t in tensors]
    cosines = []
    for i in range(n):
        for j in range(i + 1, n):
            ni, nj = np.linalg.norm(vectors[i]), np.linalg.norm(vectors[j])
            cosines.append(0.0 if ni == 0.0 or nj == 0.0 else float(np.dot(vectors[i], vectors[j]) / (ni * nj)))
    cos = float(np.mean(cosines))
    t = n * cos / (1.0 + (n - 1) * cos)
    average = sum(tensors) / n
    return (t * average + (1.0 - t) * base).astype(np.float32)


def is_frozen_hybrid_tensor(name, extra_frozen_patterns=()):
    """True for recurrent decay/short-conv tensors (``A_log``, ``dt_bias``, ``conv1d``) and ``mtp.*`` heads."""
    parts = str(name).split(".")
    if parts[0] == "mtp" or "mtp" in parts:
        return True
    for part in parts:
        if part in ("A_log", "dt_bias", "conv1d") or part.startswith("conv1d_"):
            return True
    for pattern in extra_frozen_patterns:
        if pattern and (str(name) == pattern or str(name).startswith(pattern) or re.search(pattern, str(name))):
            return True
    return False


def classify_hybrid_tensor(name, split_layer=None, num_layers=None, extra_frozen_patterns=()):
    """Classifies a checkpoint tensor into ``frozen``, ``early_recurrent``, ``late_attention_mlp``, or ``shared``."""
    if is_frozen_hybrid_tensor(name, extra_frozen_patterns=extra_frozen_patterns):
        return "frozen"
    match = _LAYER_INDEX_RE.search(str(name))
    layer_idx = int(match.group(1)) if match else None
    cutoff = int(split_layer) if split_layer is not None else (int(num_layers) // 2 if num_layers is not None else None)
    lowered = str(name).lower()
    if layer_idx is not None:
        if cutoff is not None:
            return "early_recurrent" if layer_idx < cutoff else "late_attention_mlp"
        if any(token in lowered for token in _RECURRENT_TOKENS):
            return "early_recurrent"
        if any(token in lowered for token in _LATE_ATTN_MLP_TOKENS):
            return "late_attention_mlp"
        return "early_recurrent" if layer_idx == 0 else "late_attention_mlp"
    if any(token in lowered for token in _RECURRENT_TOKENS):
        return "early_recurrent"
    return "shared"


def tensor_bytes_sha256(tensor):
    """Exact byte-level SHA-256 of a tensor (raw ``bytes``/``bytearray``/``memoryview`` or contiguous NumPy array)."""
    if isinstance(tensor, (bytes, bytearray, memoryview)):
        return hashlib.sha256(bytes(tensor)).hexdigest()
    contiguous = np.ascontiguousarray(tensor)
    header = ("%s:%s:" % (contiguous.dtype.str, ",".join(str(dim) for dim in contiguous.shape))).encode("ascii")
    digest = hashlib.sha256(header)
    digest.update(memoryview(contiguous).cast("B"))
    return digest.hexdigest()


def snapshot_frozen_digests(state_dict, extra_frozen_patterns=()):
    """Records pre-merge SHA-256 digests for all frozen hybrid tensors in ``state_dict``."""
    return {
        name: tensor_bytes_sha256(value)
        for name, value in sorted(state_dict.items())
        if is_frozen_hybrid_tensor(name, extra_frozen_patterns=extra_frozen_patterns)
    }


def verify_frozen_digests(expected_digests, merged_state_dict):
    """Verifies byte-for-byte SHA-256 preservation of every frozen tensor after merge."""
    verified = {}
    for name, expected_sha in sorted(expected_digests.items()):
        if name not in merged_state_dict:
            raise FrozenTensorTamperedError("Frozen hybrid tensor %r is missing from merged state." % name)
        actual_sha = tensor_bytes_sha256(merged_state_dict[name])
        if actual_sha != expected_sha:
            raise FrozenTensorTamperedError(
                "Frozen hybrid tensor %r failed SHA-256 preservation (expected %s, got %s)."
                % (name, expected_sha, actual_sha)
            )
        verified[name] = actual_sha
    return verified


def _default_group_weights(count, prefer_first):
    if count < 2:
        return [1.0] * count
    if count == 2:
        return [0.7, 0.3] if prefer_first else [0.3, 0.7]
    lead = 0.7
    rest = (1.0 - lead) / (count - 1)
    return ([lead] + [rest] * (count - 1)) if prefer_first else ([rest] * (count - 1) + [lead])


def _copy_frozen_value(value):
    if isinstance(value, (bytes, bytearray)):
        return bytes(value)
    if isinstance(value, memoryview):
        return value.tobytes()
    return np.array(value, copy=True)


def _parse_weight_param(raw_weights, count, fallback):
    if raw_weights is None:
        return list(fallback)
    if isinstance(raw_weights, str):
        parsed = [float(item) for item in raw_weights.split(",") if item.strip()]
    else:
        parsed = [float(item) for item in raw_weights]
    if len(parsed) != count:
        raise ValueError("Expected %d group weights, got %d." % (count, len(parsed)))
    return parsed


def hybrid_module_split_tensor(name, tensors, base=None, weights=None, params=None):
    """Per-tensor entry point for ``hybrid_module_split`` inside ``merge_tensor``."""
    cfg = dict(params or {})
    freeze_source = int(cfg.get("freeze_source", 0))
    if not 0 <= freeze_source < len(tensors):
        raise ValueError("freeze_source=%d out of range for %d models." % (freeze_source, len(tensors)))
    extra_frozen = tuple(cfg.get("extra_frozen_patterns", ()))
    group = classify_hybrid_tensor(
        name,
        split_layer=cfg.get("split_layer"),
        num_layers=cfg.get("num_layers"),
        extra_frozen_patterns=extra_frozen,
    )
    if group == "frozen":
        return np.array(tensors[freeze_source], dtype=np.float32, copy=True)

    count = len(tensors)
    early_method = str(cfg.get("early_method", "linear"))
    late_method = str(cfg.get("late_method", "linear"))
    if early_method == "hybrid_module_split" or late_method == "hybrid_module_split":
        raise ValueError("Sub-methods of hybrid_module_split cannot recursively be hybrid_module_split.")

    early_weights = _parse_weight_param(
        cfg.get("early_weights"),
        count,
        weights if weights is not None else _default_group_weights(count, prefer_first=True),
    )
    late_weights = _parse_weight_param(
        cfg.get("late_weights"),
        count,
        weights if weights is not None else _default_group_weights(count, prefer_first=False),
    )
    if group == "early_recurrent":
        sub_params = dict(cfg.get("early_params", {}))
        if "early_t" in cfg and "t" not in sub_params:
            sub_params["t"] = float(cfg["early_t"])
        if "seed" in cfg and "seed" not in sub_params:
            sub_params["seed"] = cfg["seed"]
        return merge_tensor(early_method, name, tensors, base, early_weights, sub_params)
    if group == "late_attention_mlp":
        sub_params = dict(cfg.get("late_params", {}))
        if "late_t" in cfg and "t" not in sub_params:
            sub_params["t"] = float(cfg["late_t"])
        if "seed" in cfg and "seed" not in sub_params:
            sub_params["seed"] = cfg["seed"]
        return merge_tensor(late_method, name, tensors, base, late_weights, sub_params)

    shared_weights = _parse_weight_param(
        cfg.get("shared_weights"),
        count,
        weights if weights is not None else [1.0 / count] * count,
    )
    shared_method = str(cfg.get("shared_method", "linear"))
    sub_params = dict(cfg.get("shared_params", {}))
    if "seed" in cfg and "seed" not in sub_params:
        sub_params["seed"] = cfg["seed"]
    return merge_tensor(shared_method, name, tensors, base, shared_weights, sub_params)


def hybrid_module_split_merge(
    models,
    base=None,
    *,
    split_layer=None,
    num_layers=None,
    early_method="linear",
    late_method="linear",
    early_weights=None,
    late_weights=None,
    early_params=None,
    late_params=None,
    shared_method="linear",
    shared_weights=None,
    shared_params=None,
    freeze_source=0,
    extra_frozen_patterns=(),
    verify_sha256=True,
):
    """Merges hybrid linear-RNN + attention state dicts with frozen tensor byte-exact SHA-256 verification.

    Early recurrent/GDN layers and late full-attention/MLP layers receive independent merge methods and weights,
    while sensitive recurrent decay parameters (``A_log``, ``dt_bias``, ``conv1d``) and ``mtp.*`` speculative
    heads are copied verbatim from ``models[freeze_source]`` (preserving original dtype/bytes) and verified by
    SHA-256 before returning ``(merged_dict, report)``.
    """
    if len(models) < 2:
        raise ValueError("hybrid_module_split_merge requires at least 2 model state dicts.")
    if not 0 <= int(freeze_source) < len(models):
        raise ValueError("freeze_source=%r out of range for %d models." % (freeze_source, len(models)))
    anchor_model = models[int(freeze_source)]
    expected_keys = set(anchor_model.keys())
    for idx, candidate in enumerate(models):
        if set(candidate.keys()) != expected_keys:
            raise ValueError("Model %d tensor keys differ from freeze_source model." % idx)
    if base is not None and set(base.keys()) != expected_keys:
        raise ValueError("Base model tensor keys differ from merged models.")
    if (early_method in NEEDS_BASE or late_method in NEEDS_BASE or shared_method in NEEDS_BASE) and base is None:
        raise ValueError("A base state dict is required when early/late/shared merge method uses task vectors.")

    frozen_before = snapshot_frozen_digests(anchor_model, extra_frozen_patterns=extra_frozen_patterns)
    params = {
        "split_layer": split_layer,
        "num_layers": num_layers,
        "early_method": early_method,
        "late_method": late_method,
        "early_weights": early_weights,
        "late_weights": late_weights,
        "early_params": dict(early_params or {}),
        "late_params": dict(late_params or {}),
        "shared_method": shared_method,
        "shared_weights": shared_weights,
        "shared_params": dict(shared_params or {}),
        "freeze_source": int(freeze_source),
        "extra_frozen_patterns": tuple(extra_frozen_patterns),
    }

    merged = {}
    groups = {"frozen": [], "early_recurrent": [], "late_attention_mlp": [], "shared": []}
    for name in sorted(expected_keys):
        group = classify_hybrid_tensor(
            name,
            split_layer=split_layer,
            num_layers=num_layers,
            extra_frozen_patterns=extra_frozen_patterns,
        )
        groups[group].append(name)
        if group == "frozen":
            merged[name] = _copy_frozen_value(anchor_model[name])
        else:
            per_model = [np.asarray(m[name], dtype=np.float32) for m in models]
            base_tensor = np.asarray(base[name], dtype=np.float32) if base is not None else None
            merged[name] = hybrid_module_split_tensor(name, per_model, base=base_tensor, params=params)

    verified_digests = verify_frozen_digests(frozen_before, merged) if verify_sha256 else {}
    report = {
        "method": "hybrid_module_split",
        "splitLayer": split_layer,
        "numLayers": num_layers,
        "earlyMethod": early_method,
        "lateMethod": late_method,
        "freezeSource": int(freeze_source),
        "groups": groups,
        "frozenDigestsBefore": frozen_before,
        "frozenDigestsAfter": verified_digests,
        "sha256Verified": bool(verify_sha256),
    }
    return merged, report


def merge_tensor(method, name, tensors, base, weights, params):
    if method == "linear":
        return linear(tensors, weights)
    if method == "slerp":
        return slerp(tensors[0], tensors[1], params.get("t", 0.5))
    if method == "task_arithmetic":
        return task_arithmetic(base, tensors, weights, params.get("scale", 1.0))
    if method == "ties":
        return ties(base, tensors, params.get("density", 0.2), params.get("scale", 1.0))
    if method == "dare":
        return dare(base, tensors, weights, params.get("drop", 0.9), params.get("scale", 1.0), params.get("seed", 0), name)
    if method == "model_stock":
        return model_stock(base, tensors)
    if method == "hybrid_module_split":
        return hybrid_module_split_tensor(name, tensors, base=base, weights=weights, params=params)
    raise ValueError("Unknown merge method %r; expected one of %s." % (method, ", ".join(METHODS)))
