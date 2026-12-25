# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Dual-timescale LoRA rank allocation (specs/train-dt-lora-rank-allocation-row-2003.md).

The LoRA rank is split into a stable block and a dynamic block inside the same ``lora_a`` /
``lora_b`` matrices. The stable block trains first; it is then frozen and the dynamic block trains
on the residual. The mask is a pure function of the global iteration, so resume continues the same
phase. This module owns the split, the schedule and the gradient mask; it does no model loading and
does not touch the network.
"""

STABLE_FRACTION_DEFAULT = 0.5
CONFIG_KEYS = ("stableRank", "stableFraction")


def split_rank(rank, stable_rank):
    """Return ``(stable_rank, dynamic_rank)`` or raise with the reason the split is unusable."""
    rank = _integer(rank, "rank")
    stable_rank = _integer(stable_rank, "stableRank")
    if rank < 2:
        raise ValueError("DT-LoRA needs a rank of at least 2; this job asks for rank %d." % rank)
    if stable_rank < 1:
        raise ValueError("DT-LoRA needs a stable rank of at least 1; this job asks for %d." % stable_rank)
    if stable_rank >= rank:
        raise ValueError(
            "DT-LoRA needs both branches: stableRank %d must be smaller than rank %d." % (stable_rank, rank)
        )
    return stable_rank, rank - stable_rank


def _integer(value, name):
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError("DT-LoRA %s must be an integer." % name)
    return value


def _fraction(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("DT-LoRA stableFraction must be a number.")
    value = float(value)
    if not 0.1 <= value <= 0.9:
        raise ValueError("DT-LoRA stableFraction must be between 0.1 and 0.9; this job asks for %s." % value)
    return value


def plan(rank, stable_rank, stable_fraction, iterations):
    """The validated plan for one job, including the global step at which the branches switch."""
    stable_rank, dynamic_rank = split_rank(rank, stable_rank)
    iterations = _integer(iterations, "iterations")
    if iterations < 2:
        raise ValueError("DT-LoRA needs at least two iterations so both branches train; this job has %d." % iterations)
    stable_fraction = _fraction(stable_fraction)
    stable_steps = int(round(iterations * stable_fraction))
    stable_steps = max(1, min(iterations - 1, stable_steps))
    return {
        "rank": rank,
        "stableRank": stable_rank,
        "dynamicRank": dynamic_rank,
        "stableFraction": stable_fraction,
        "stableSteps": stable_steps,
        "dynamicSteps": iterations - stable_steps,
    }


def plan_from_values(rank, raw, iterations):
    """Validate the public ``dtLora`` object; ``None`` means plain LoRA and stays ``None``."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("DT-LoRA settings must be an object with stableRank and stableFraction.")
    unknown = sorted(set(raw) - set(CONFIG_KEYS))
    if unknown:
        raise ValueError("DT-LoRA settings have unknown fields: %s." % ", ".join(unknown))
    if "stableRank" not in raw:
        raise ValueError("DT-LoRA settings need stableRank.")
    return plan(rank, raw["stableRank"], raw.get("stableFraction", STABLE_FRACTION_DEFAULT), iterations)


def plan_from_hp(hp, iterations):
    """Validate the ``dtLora`` field of a job's hyperparameters before any model is loaded."""
    raw = hp.get("dtLora")
    if raw is None:
        return None
    method = str(hp.get("method", "sft"))
    if method != "sft":
        raise ValueError("DT-LoRA is trained by the SFT loop only; %s has a different objective." % method)
    fine_tune_type = str(hp.get("fineTuneType", "lora"))
    if fine_tune_type != "lora":
        raise ValueError("DT-LoRA splits LoRA rank; choose LoRA, not %s." % fine_tune_type)
    if bool(hp.get("sequencePacking", False)):
        raise ValueError("DT-LoRA does not support sequence packing; turn packing off.")
    return plan_from_values(int(hp["rank"]), raw, iterations)


def plan_from_args(args):
    """The plan a training argument namespace carries, or ``None``. Refuses unsupported loops."""
    raw = getattr(args, "dt_lora", None)
    if raw is None:
        return None
    rank = int(args.lora_parameters["rank"])
    iterations = int(getattr(args, "total_iterations", args.iters))
    hp = {
        "dtLora": raw,
        "rank": rank,
        "method": getattr(args, "method", "sft"),
        "fineTuneType": getattr(args, "fine_tune_type", "lora"),
        "sequencePacking": bool(getattr(args, "sequence_packing", False)),
    }
    return plan_from_hp(hp, iterations)


def branch_mask(plan_value, global_iteration):
    """``1.0`` for a branch that trains at this global iteration, ``0.0`` for the frozen one."""
    rank = plan_value["rank"]
    stable_rank = plan_value["stableRank"]
    if global_iteration <= plan_value["stableSteps"]:
        values = [1.0] * stable_rank + [0.0] * (rank - stable_rank)
    else:
        values = [0.0] * stable_rank + [1.0] * (rank - stable_rank)
    return values


def _rank_axis(value, name, rank):
    shape = tuple(getattr(value, "shape", ()))
    if len(shape) == 2 and name.endswith(".lora_a") and shape[-1] == rank:
        return 1
    if len(shape) == 2 and name.endswith(".lora_b") and shape[0] == rank:
        return 0
    return None


def mask_gradients(gradients, mask):
    """Zero the frozen branch of every LoRA gradient tree, before accumulation and the update.

    ``gradients`` is an MLX tree; ``mask`` is a length-``rank`` MLX array, or ``None`` for plain
    LoRA. A tree without LoRA leaves is returned unchanged, so the same call site works for full
    fine-tuning.
    """
    if mask is None:
        return gradients
    import mlx.core as mx
    from mlx.utils import tree_flatten, tree_unflatten

    flat = dict(tree_flatten(gradients))
    rank = int(mask.shape[0])
    found = False
    for name, value in flat.items():
        axis = _rank_axis(value, name, rank)
        if axis is None:
            continue
        reshaped = mask.reshape((1, rank)) if axis == 1 else mask.reshape((rank, 1))
        flat[name] = value * reshaped.astype(value.dtype)
        found = True
    if not found:
        return gradients
    return tree_unflatten(list(flat.items()))


def mask_tensor(plan_value, global_iteration, mx_module=None):
    """The mask as an MLX array; ``None`` for a plain-LoRA job (no masking at all)."""
    if plan_value is None:
        return None
    import mlx.core as mx

    module = mx_module or mx
    return module.array(branch_mask(plan_value, global_iteration), dtype=module.float32)
