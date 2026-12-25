# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Validation and publication for CPU checkpoint merges. The caller supplies the tensor backend."""

from collections.abc import Mapping
from contextlib import contextmanager
import math
from numbers import Real
import os
from pathlib import Path
import tempfile
from threading import RLock


ATTN_GDN_ONLY = "attn_gdn_only"
_ATTN_GDN_MODULES = frozenset(("self_attn", "attention", "attn", "linear_attn", "gated_delta", "gated_delta_net", "gdn"))
_MERGE_DEVICE_LOCK = RLock()


@contextmanager
def cpu_merge_device_guard(mx):
    """Scope the process-wide device and cache changes to one shard operation."""
    with _MERGE_DEVICE_LOCK:
        previous_device = mx.default_device()
        mx.set_default_device(mx.cpu)
        try:
            previous_limit = mx.set_cache_limit(0)
            try:
                yield
            finally:
                mx.set_cache_limit(previous_limit)
        finally:
            mx.set_default_device(previous_device)


@contextmanager
def atomic_shard_path(destination):
    """Yield a same-directory staging path and publish it only after the writer exits."""
    destination = Path(destination)
    fd, temporary = tempfile.mkstemp(prefix=f".{destination.stem}.", suffix=destination.suffix,
                                     dir=destination.parent)
    try:
        os.close(fd)
        yield Path(temporary)
        os.replace(temporary, destination)
    finally:
        Path(temporary).unlink(missing_ok=True)


def assert_nax_gdn_unmasked(mask):
    """Require callers with a mask to select checkpointed recurrence before NAX dispatch."""
    if mask is not None:
        raise ValueError("The NAX gated delta update requires mask=None. Use checkpointed recurrence for masked batches.")


def quantize_from_fp32_only(mx, weights, *, group_size, bits):
    """Quantize directly from FP32 and materialize each result before returning it."""
    if weights.dtype != mx.float32:
        raise ValueError("Q%d quantization requires FP32 merged weights. Pass the weights before casting to BF16 or FP16." % bits)
    outputs = mx.quantize(weights, group_size=group_size, bits=bits)
    for tensor in outputs:
        mx.eval(tensor)
    return outputs


def validate_lora_delta_rms_floor(layer_rms_map, min_rms=6.5e-5):
    """Refuse adapter evidence that cannot clear the verify-time precision floor."""
    if isinstance(min_rms, bool) or not isinstance(min_rms, Real) or not math.isfinite(min_rms) or min_rms <= 0:
        raise ValueError("The LoRA delta RMS floor must be finite and positive.")
    if not isinstance(layer_rms_map, Mapping) or not layer_rms_map:
        raise ValueError("Per-layer LoRA delta RMS evidence is required.")
    for layer, rms in layer_rms_map.items():
        if isinstance(rms, bool) or not isinstance(rms, Real) or not math.isfinite(rms) or rms < min_rms:
            raise ValueError(f"LoRA delta RMS for {layer} is {rms!r}. Expected a finite value of at least {min_rms:g}.")


def is_shared_expert_tensor(key):
    return bool({"shared_expert", "shared_experts"}.intersection(key.split(".")))


def is_attn_gdn_tensor(key):
    return bool(_ATTN_GDN_MODULES.intersection(key.split("."))) and not is_shared_expert_tensor(key)


def validate_moe_merge_target_mode(target_mode, adapted_keys):
    """Check the supported mode and the keys with nonzero adapter updates."""
    if target_mode != ATTN_GDN_ONLY:
        raise ValueError(f"Unsupported MoE merge target mode {target_mode!r}. Expected {ATTN_GDN_ONLY!r}.")
    for key in adapted_keys:
        if is_shared_expert_tensor(key):
            raise ValueError(f"{key} has a nonzero shared-expert update. Keep shared experts frozen in Q4.")
        if not is_attn_gdn_tensor(key):
            raise ValueError(f"{key} is outside the attention and gated delta merge targets.")
