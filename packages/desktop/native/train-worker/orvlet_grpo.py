# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Bounded on-policy GRPO for the existing local Train and export worker."""

import json
import math
import time
import unicodedata
from pathlib import Path


def normalize_answer(value):
    if not isinstance(value, str):
        raise ValueError("GRPO answers must be strings.")
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


def exact_match_reward(expected, actual):
    expected_normalized = normalize_answer(expected)
    actual_normalized = normalize_answer(actual)
    return float(bool(expected_normalized) and expected_normalized == actual_normalized)


VARIANTS = ("grpo", "dr_grpo", "dapo", "gspo", "rloo")
VARIANT_LABELS = {
    "grpo": "GRPO",
    "dr_grpo": "Dr. GRPO",
    "dapo": "DAPO",
    "gspo": "GSPO",
    "rloo": "RLOO",
}
# DAPO clips the ratio asymmetrically (clip-higher); the low side stays the job's grpoClipEpsilon.
DAPO_CLIP_EPSILON_HIGH = 0.28
DEFAULT_RL_MIN_HEADROOM = 0.10
DEFAULT_FLYWHEEL_MIN_ANCHOR_SHARE = 0.30


class HeadroomGateBlocked(ValueError):
    """Raised when pre-RL pass@k headroom gating routes the job to teacher distillation instead of RL."""

    def __init__(self, gate):
        self.gate = dict(gate)
        super().__init__(
            "RL blocked (%s): pass@1=%.4f, pass@%d=%.4f, headroom=%.4f < min_headroom=%.4f; %s."
            % (
                gate["reason"],
                gate["passAt1"],
                gate["k"],
                gate["passAtK"],
                gate["headroom"],
                gate["minHeadroom"],
                gate["recommendation"],
            )
        )


def _normalize_eos_token_ids(eos_token_ids):
    if eos_token_ids is None:
        return ()
    if isinstance(eos_token_ids, (int, float)) and not isinstance(eos_token_ids, bool):
        return (int(eos_token_ids),)
    return tuple(sorted({int(token_id) for token_id in eos_token_ids if token_id is not None}))


def apply_eos_advantage_protection(advantages, target_tokens, eos_token_ids=None, protect_eos_tokens=True):
    """Zeros negative advantages (``adv < 0 -> 0.0``) on EOS positions while keeping ``adv >= 0`` intact.

    Works on MLX arrays, NumPy arrays, or nested Python sequences. ``advantages`` may be 1D ``[batch]``
    or 2D ``[batch, seq_len]`` matching ``target_tokens`` ``[batch, seq_len]``.
    """
    eos_ids = _normalize_eos_token_ids(eos_token_ids)
    module_name = type(target_tokens).__module__ if target_tokens is not None else ""
    if module_name.startswith("mlx"):
        import mlx.core as mx

        adv = advantages if isinstance(advantages, mx.array) else mx.array(advantages, dtype=mx.float32)
        adv = adv.astype(mx.float32)
        if adv.ndim == 1 and target_tokens is not None:
            adv = mx.broadcast_to(adv[:, None], target_tokens.shape)
        if not protect_eos_tokens or not eos_ids or target_tokens is None:
            return adv
        is_eos = mx.zeros(target_tokens.shape, dtype=mx.bool_)
        for eid in eos_ids:
            is_eos = is_eos | (target_tokens == eid)
        return mx.where(is_eos & (adv < 0.0), 0.0, adv)

    import numpy as np

    tokens_arr = np.asarray(target_tokens, dtype=np.int64)
    adv_arr = np.asarray(advantages, dtype=np.float32)
    if adv_arr.ndim == 1:
        adv_arr = np.broadcast_to(adv_arr[:, None], tokens_arr.shape).copy()
    else:
        adv_arr = adv_arr.copy()
    if not protect_eos_tokens or not eos_ids:
        return adv_arr
    is_eos = np.isin(tokens_arr, eos_ids)
    return np.where(is_eos & (adv_arr < 0.0), np.float32(0.0), adv_arr)


def evaluate_rl_headroom_gate(pass_at_1, pass_at_k, k=8, min_headroom=DEFAULT_RL_MIN_HEADROOM):
    """Evaluates whether ``pass@k - pass@1`` clears the zero-reward wall before spending RL compute."""
    k_int = int(k)
    if isinstance(k, bool) or k_int < 2:
        raise ValueError("pass@k headroom gate requires integer k >= 2; got %r." % (k,))
    p1 = float(pass_at_1)
    pk = float(pass_at_k)
    threshold = float(min_headroom)
    if not (math.isfinite(p1) and 0.0 <= p1 <= 1.0):
        raise ValueError("pass_at_1 must be a finite probability in [0, 1]; got %r." % (pass_at_1,))
    if not (math.isfinite(pk) and 0.0 <= pk <= 1.0):
        raise ValueError("pass_at_k must be a finite probability in [0, 1]; got %r." % (pass_at_k,))
    if not (math.isfinite(threshold) and 0.0 <= threshold <= 1.0):
        raise ValueError("min_headroom must be a finite value in [0, 1]; got %r." % (min_headroom,))

    headroom = pk - p1
    zero_reward_wall = 1.0 - pk
    if pk <= 1e-12:
        allowed = False
        reason = "zero_pass_at_k"
    elif headroom < threshold - 1e-12:
        allowed = False
        reason = "insufficient_headroom"
    else:
        allowed = True
        reason = None
    recommendation = "proceed_to_rl" if allowed else "route_to_distillation"
    return {
        "allowed": allowed,
        "recommendation": recommendation,
        "action": recommendation,
        "reason": reason,
        "k": k_int,
        "passAt1": p1,
        "passAtK": pk,
        "headroom": headroom,
        "minHeadroom": threshold,
        "zeroRewardWall": zero_reward_wall,
    }


def precheck_rl_headroom(
    pass_at_1=None,
    pass_at_k=None,
    *,
    groups=None,
    k=8,
    min_headroom=DEFAULT_RL_MIN_HEADROOM,
    pass_threshold=1.0,
    raise_on_block=False,
):
    """Pre-RL entry point accepting explicit ``(pass_at_1, pass_at_k)`` or stochastic rollout ``groups``.

    When ``groups`` are supplied, each sample's ``multiplicity`` (default 1) is honoured and samples marked
    ``greedy=True`` are excluded so pass rates reflect stochastic draws with true multiplicity.
    """
    k_int = int(k)
    if groups is not None and (pass_at_1 is None or pass_at_k is None):
        if not groups:
            raise ValueError("groups must be non-empty when estimating pass@1 and pass@k.")
        p1_acc, pk_acc = 0.0, 0.0
        for group in groups:
            total_draws = 0
            passing_draws = 0
            for sample in group:
                if sample.get("greedy", False):
                    continue
                mult = int(sample.get("multiplicity", 1))
                if mult < 1:
                    raise ValueError("Rollout draw multiplicity must be >= 1; got %r." % (mult,))
                total_draws += mult
                if float(sample["reward"]) >= float(pass_threshold) - 1e-12:
                    passing_draws += mult
            if total_draws < k_int:
                raise ValueError(
                    "Each prompt group needs at least k=%d stochastic draws (after multiplicity); got %d."
                    % (k_int, total_draws)
                )
            p1_acc += passing_draws / total_draws
            failing_draws = total_draws - passing_draws
            if failing_draws < k_int:
                pk_acc += 1.0
            else:
                pk_acc += 1.0 - (math.comb(failing_draws, k_int) / math.comb(total_draws, k_int))
        pass_at_1 = p1_acc / len(groups)
        pass_at_k = pk_acc / len(groups)

    if pass_at_1 is None or pass_at_k is None:
        raise ValueError("precheck_rl_headroom requires (pass_at_1, pass_at_k) or rollout groups.")
    gate = evaluate_rl_headroom_gate(pass_at_1, pass_at_k, k=k_int, min_headroom=min_headroom)
    if raise_on_block and not gate["allowed"]:
        raise HeadroomGateBlocked(gate)
    return gate


def evaluate_diversity_collapse(rounds, k=8, min_pass_at_1_gain=1e-4, pass_at_k_tolerance=1e-4):
    """Detects flywheel diversity collapse when ``pass@1`` rises while ``pass@k`` (``k >= 4``) is flat or falling."""
    k_int = int(k)
    if isinstance(k, bool) or k_int < 4:
        raise ValueError("Diversity-collapse check requires k >= 4; got %r." % (k,))
    if len(rounds) < 2:
        return {
            "collapsed": False,
            "signal": "continue_flywheel",
            "k": k_int,
            "deltaPassAt1": 0.0,
            "deltaPassAtK": 0.0,
            "triggeredAtRound": None,
        }

    def _read_metric(entry, camel_key, snake_key):
        val = entry.get(camel_key, entry.get(snake_key))
        if val is None or not math.isfinite(float(val)):
            raise ValueError("Round entry is missing finite %s/%s: %r" % (camel_key, snake_key, entry))
        return float(val)

    last_dp1, last_dpk = 0.0, 0.0
    for idx in range(1, len(rounds)):
        prev, curr = rounds[idx - 1], rounds[idx]
        row_k = int(curr.get("k", prev.get("k", k_int)))
        if row_k < 4:
            raise ValueError("Diversity-collapse check requires round k >= 4; got %r." % (row_k,))
        p1_prev = _read_metric(prev, "passAt1", "pass_at_1")
        pk_prev = _read_metric(prev, "passAtK", "pass_at_k")
        p1_curr = _read_metric(curr, "passAt1", "pass_at_1")
        pk_curr = _read_metric(curr, "passAtK", "pass_at_k")
        last_dp1 = p1_curr - p1_prev
        last_dpk = pk_curr - pk_prev
        if last_dp1 > float(min_pass_at_1_gain) and last_dpk <= float(pass_at_k_tolerance):
            return {
                "collapsed": True,
                "signal": "stop_flywheel_diversity_collapse",
                "k": row_k,
                "deltaPassAt1": last_dp1,
                "deltaPassAtK": last_dpk,
                "triggeredAtRound": int(curr.get("round", idx)),
            }
    return {
        "collapsed": False,
        "signal": "continue_flywheel",
        "k": k_int,
        "deltaPassAt1": last_dp1,
        "deltaPassAtK": last_dpk,
        "triggeredAtRound": None,
    }


def validate_flywheel_anchor_mix(fresh_count, anchor_count, min_anchor_share=DEFAULT_FLYWHEEL_MIN_ANCHOR_SHARE):
    """Validates that a flywheel SFT dataset preserves at least ``min_anchor_share`` real-anchor/replay data."""
    f_cnt = int(fresh_count)
    a_cnt = int(anchor_count)
    alpha = float(min_anchor_share)
    if f_cnt < 0 or a_cnt < 0:
        raise ValueError("Counts must be non-negative.")
    if not (math.isfinite(alpha) and 0.0 < alpha < 1.0):
        raise ValueError("min_anchor_share must be in (0, 1); got %r." % (min_anchor_share,))
    total = f_cnt + a_cnt
    if total == 0:
        return {"valid": True, "anchorShare": 0.0, "syntheticShare": 0.0, "minAnchorShare": alpha, "reason": None}
    anchor_share = a_cnt / total
    synthetic_share = f_cnt / total
    if f_cnt > 0 and a_cnt == 0:
        return {
            "valid": False,
            "anchorShare": 0.0,
            "syntheticShare": 1.0,
            "minAnchorShare": alpha,
            "reason": "pure_synthetic_recursion",
        }
    valid = anchor_share + 1e-12 >= alpha
    return {
        "valid": valid,
        "anchorShare": anchor_share,
        "syntheticShare": synthetic_share,
        "minAnchorShare": alpha,
        "reason": None if valid else "anchor_share_below_floor",
    }


def assemble_flywheel_sft_mix(
    fresh_verified,
    real_anchor_and_replay,
    min_anchor_share=DEFAULT_FLYWHEEL_MIN_ANCHOR_SHARE,
    keep_all_anchors=False,
):
    """Assembles an anti-collapse flywheel SFT mix (default 70% fresh verified / 30% real-anchor + replay)."""
    alpha = float(min_anchor_share)
    if not (math.isfinite(alpha) and 0.0 < alpha < 1.0):
        raise ValueError("min_anchor_share must be in (0, 1); got %r." % (min_anchor_share,))
    fresh_list = list(fresh_verified)
    anchor_list = list(real_anchor_and_replay)
    if not fresh_list and not anchor_list:
        return {
            "items": [],
            "freshKept": [],
            "anchorKept": [],
            "freshDroppedCount": 0,
            "anchorShare": 0.0,
            "syntheticShare": 0.0,
            "minAnchorShare": alpha,
        }
    if fresh_list and not anchor_list:
        raise ValueError(
            "Flywheel SFT mix requires real-anchor/replay data (min_anchor_share=%.2f); pure synthetic recursion is refused."
            % alpha
        )
    if not fresh_list:
        return {
            "items": list(anchor_list),
            "freshKept": [],
            "anchorKept": list(anchor_list),
            "freshDroppedCount": 0,
            "anchorShare": 1.0,
            "syntheticShare": 0.0,
            "minAnchorShare": alpha,
        }

    needed_anchors = math.ceil((len(fresh_list) * alpha / (1.0 - alpha)) - 1e-12)
    if len(anchor_list) >= needed_anchors:
        fresh_kept = fresh_list
        anchor_kept = anchor_list if keep_all_anchors else anchor_list[:needed_anchors]
    else:
        max_fresh = math.floor((len(anchor_list) * (1.0 - alpha) / alpha) + 1e-12)
        if max_fresh < 1:
            raise ValueError(
                "Anchor pool (%d) is too small to admit any fresh synthetic item at min_anchor_share=%.2f."
                % (len(anchor_list), alpha)
            )
        ranked_fresh = sorted(
            enumerate(fresh_list),
            key=lambda pair: (
                -(float(pair[1].get("score", 0.0)) if isinstance(pair[1], dict) else float(getattr(pair[1], "score", 0.0))),
                pair[0],
            ),
        )
        kept_indices = {idx for idx, _ in ranked_fresh[:max_fresh]}
        fresh_kept = [item for idx, item in enumerate(fresh_list) if idx in kept_indices]
        anchor_kept = anchor_list

    total = len(fresh_kept) + len(anchor_kept)
    return {
        "items": fresh_kept + anchor_kept,
        "freshKept": fresh_kept,
        "anchorKept": anchor_kept,
        "freshDroppedCount": len(fresh_list) - len(fresh_kept),
        "anchorShare": len(anchor_kept) / total,
        "syntheticShare": len(fresh_kept) / total,
        "minAnchorShare": alpha,
    }


def _finite_rewards(rewards):
    values = [float(value) for value in rewards]
    if len(values) < 2 or any(not math.isfinite(value) for value in values):
        raise ValueError("Group-relative RL needs at least two finite rewards per prompt group.")
    return values


def group_advantages(rewards):
    """Population-normalized group rewards, or None when the group has no learning signal."""
    values = _finite_rewards(rewards)
    mean = sum(values) / len(values)
    variance = sum((value - mean) ** 2 for value in values) / len(values)
    if variance <= 1e-12:
        return None
    deviation = math.sqrt(variance)
    return [(value - mean) / deviation for value in values]


def variant_advantages(rewards, variant="grpo"):
    """Within-group advantages for one variant; None when the group carries no learning signal.

    GRPO normalizes by the group's population standard deviation. Dr. GRPO keeps the mean baseline but drops that
    division (its gradient is not dilated by prompts whose answers barely vary). DAPO uses the GRPO normalization and
    additionally filters prompts that are all correct or all wrong before this point. RLOO uses the leave-one-out mean
    as an unbiased baseline instead of the group mean. GSPO keeps the GRPO advantage and moves the importance ratio to
    the sequence level in the objective.
    """
    if variant not in VARIANTS:
        raise ValueError("Unknown group-relative variant %r; expected one of %s." % (variant, ", ".join(VARIANTS)))
    values = _finite_rewards(rewards)
    mean = sum(values) / len(values)
    if max(values) - min(values) <= 1e-12:
        return None
    if variant in ("grpo", "dapo", "gspo"):
        return group_advantages(values)
    if variant == "dr_grpo":
        return [value - mean for value in values]
    total = sum(values)
    count = len(values)
    return [value - (total - value) / (count - 1) for value in values]


class RewardFunction:
    """Exact-match rewards, or the job's local verifier script run in its own sandboxed process.

    The script protocol is the one vision-language GRPO already uses (specs/train-vlm-grpo-row-1635.md): one JSON
    line ``{"id","prompt","expected","response"}`` in, one ``{"reward": number in [0,1]}`` line out. The script must be
    a .py file directly inside the dataset folder, so a job never executes an arbitrary path outside its data.
    """

    def __init__(self, dataset_directory=None, script=None):
        self.script = script
        self.scorer = None
        if script:
            if dataset_directory is None:
                raise ValueError("A verifier script needs the dataset directory that contains it.")
            from orvlet_vlm_rewards import RewardScorer, RewardError

            self.RewardError = RewardError
            self.scorer = RewardScorer(dataset_directory, script)
        self.calls = 0

    def score(self, index, prompt, expected, response):
        if self.scorer is None:
            return exact_match_reward(expected, response)
        self.calls += 1
        return self.scorer.score(
            {"id": str(index), "prompt": prompt, "answer": expected, "reward": {"type": "script"}},
            response,
        )

    def close(self):
        if self.scorer is not None:
            self.scorer.close()


def prepare_dataset(directory, tokenizer, max_length):
    """Tokenize prompts and retain expected answers only for reward evaluation."""
    datasets, lengths = [], []
    for name in ("train", "valid"):
        rows, prompt_lengths = [], []
        path = Path(directory) / (name + ".jsonl")
        lines = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
        for line_number, line in enumerate(lines, 1):
            try:
                value = json.loads(line)
            except json.JSONDecodeError as error:
                raise ValueError(f"{name} line {line_number}: invalid completion JSON.") from error
            if not isinstance(value, dict):
                raise ValueError(f"{name} line {line_number}: a completion example must be a JSON object.")
            if any(not isinstance(value.get(key), str) or not value[key].strip() for key in ("prompt", "completion")):
                raise ValueError(f"{name} line {line_number}: GRPO needs non-empty prompt and completion strings.")
            prompt = tokenizer.apply_chat_template(
                [{"role": "user", "content": value["prompt"]}],
                tokenize=True,
                add_generation_prompt=True,
            )
            prompt = [int(token) for token in prompt]
            if len(prompt) >= max_length:
                raise ValueError(
                    f"{name} line {line_number}: prompt leaves no response token within the sequence limit."
                )
            if not normalize_answer(value["completion"]):
                raise ValueError(f"{name} line {line_number}: expected answer is empty after normalization.")
            # The prompt text rides along so a verifier script sees the same question the model saw.
            rows.append((prompt, value["completion"], value["prompt"]))
            prompt_lengths.append(len(prompt))
        datasets.append(rows)
        lengths.append(prompt_lengths)
    return datasets[0], datasets[1], lengths[0], lengths[1]


def _padded_tokens(sequences):
    import numpy as np

    lengths = [len(sequence) for sequence in sequences]
    if not lengths or min(lengths) < 2:
        raise ValueError("GRPO needs a prompt and at least one sampled action token.")
    tokens = np.zeros((len(sequences), max(lengths)), dtype=np.int32)
    for index, sequence in enumerate(sequences):
        tokens[index, :len(sequence)] = sequence
    return tokens, lengths


def log_softmax(logits):
    """Stable log-softmax over the last axis; MLX core has no log_softmax of its own."""
    import mlx.core as mx

    return logits - mx.logsumexp(logits, axis=-1, keepdims=True)


def _token_log_probabilities(model, sequences, prompt_lengths, temperature):
    import mlx.core as mx
    from orvlet_fused_head import fused_selected_logps

    tokens, lengths = _padded_tokens(sequences)
    tokens = mx.array(tokens)
    # Row 2700: a dense head is scored tile by tile, so the detached score pass never holds the
    # whole [batch, positions, vocab] logits tensor. A quantized or LoRA-wrapped head keeps the
    # full path.
    selected = fused_selected_logps(model, tokens, temperature)
    if selected is None:
        logits = model(tokens[:, :-1]).astype(mx.float32) / temperature
        log_probabilities = log_softmax(logits)
        labels = tokens[:, 1:]
        selected = mx.take_along_axis(log_probabilities, labels[..., None], axis=-1).squeeze(-1)
    positions = mx.arange(1, tokens.shape[1])
    prompt_offsets = mx.array(prompt_lengths)[:, None]
    sequence_lengths = mx.array(lengths)[:, None]
    mask = (positions[None, :] >= prompt_offsets) & (positions[None, :] < sequence_lengths)
    return mx.where(mask, selected, 0.0), mask, tokens


def normalisation_for(variant):
    """How the masked token objective is reduced to one loss.

    ``sequence`` is GRPO/GSPO/RLOO's mean of per-response token means. ``token`` is DAPO's token-level loss (every
    response token weighs the same, so long responses are not down-weighted). ``constant`` is Dr. GRPO's fixed
    denominator, which removes the per-response length division entirely.
    """
    if variant == "dapo":
        return "token"
    if variant == "dr_grpo":
        return "constant"
    return "sequence"


def grpo_objective(policy_logps, old_logps, reference_logps, mask, advantages, clip_epsilon, kl_coefficient,
                   variant="grpo", clip_epsilon_high=None, *, protect_eos_tokens=True, eos_token_ids=None,
                   target_tokens=None):
    """Masked clipped policy objective with the GRPO family's nonnegative KL estimator.

    ``gspo`` clips the sequence-level importance ratio ``exp(mean_t(log pi - log pi_old))`` and applies it to every
    response token; the other variants clip each token ratio. ``dapo`` uses clip-higher (a larger upper bound) when
    ``clip_epsilon_high`` is given. When ``protect_eos_tokens`` is True (default) and ``target_tokens`` plus
    ``eos_token_ids`` are supplied, negative advantages on EOS token positions are zeroed (``adv < 0 -> 0.0``) so
    failed rollouts never degrade autonomous stopping calibration, while positive advantages remain intact.
    Zero-variance groups never reach this function: the caller filters them.
    """
    import mlx.core as mx

    if variant not in VARIANTS:
        raise ValueError("Unknown group-relative variant %r; expected one of %s." % (variant, ", ".join(VARIANTS)))
    upper = float(clip_epsilon) if clip_epsilon_high is None else float(clip_epsilon_high)
    if not 0 < clip_epsilon <= upper:
        raise ValueError("The policy ratio clip needs 0 < low <= high.")
    log_ratio = mx.where(mask, policy_logps - old_logps, 0.0)
    adv_array = advantages if isinstance(advantages, mx.array) else mx.array(advantages, dtype=mx.float32)
    adv_array = adv_array.astype(mx.float32)
    if adv_array.ndim == 1:
        adv_array = adv_array[:, None]
    if protect_eos_tokens and target_tokens is not None and eos_token_ids is not None:
        adv_array = apply_eos_advantage_protection(
            adv_array,
            target_tokens,
            eos_token_ids=eos_token_ids,
            protect_eos_tokens=True,
        )
    token_counts = mx.maximum(mask.sum(axis=1), 1)
    if variant == "gspo":
        sequence_log_ratio = (log_ratio * mask).sum(axis=1) / token_counts
        ratio = mx.exp(sequence_log_ratio)[:, None]
    else:
        ratio = mx.exp(log_ratio)
    clipped_ratio = mx.clip(ratio, 1.0 - clip_epsilon, 1.0 + upper)
    policy_term = mx.minimum(ratio * adv_array, clipped_ratio * adv_array)
    reference_delta = mx.where(mask, reference_logps - policy_logps, 0.0)
    kl = mx.exp(reference_delta) - reference_delta - 1.0
    token_objective = mx.where(mask, policy_term - kl_coefficient * kl, 0.0)
    mode = normalisation_for(variant)
    if mode == "token":
        denominator = mx.maximum(mask.sum(), 1.0)
    elif mode == "constant":
        denominator = float(mask.shape[0] * mask.shape[1])
    else:
        return -(token_objective.sum(axis=1) / token_counts).mean()
    return -(token_objective.sum() / denominator)


def _detached_scores(model, sequences, prompt_lengths, temperature):
    import mlx.core as mx

    scores, mask, _ = _token_log_probabilities(model, sequences, prompt_lengths, temperature)
    mx.eval(scores, mask)
    return scores.tolist(), mask.tolist()


def _reference_scores(model, sequences, prompt_lengths, temperature):
    import mlx.core as mx

    disabled = []
    for _, module in model.named_modules():
        try:
            weights = module["lora_b"]
        except (KeyError, TypeError):
            continue
        disabled.append((module, weights))
        module["lora_b"] = mx.zeros_like(weights)
    if not disabled:
        raise ValueError("GRPO could not identify the LoRA layers for the frozen reference policy.")
    try:
        scores, _ = _detached_scores(model, sequences, prompt_lengths, temperature)
        return scores
    finally:
        for module, weights in disabled:
            module["lora_b"] = weights


def _sample_response(model, tokenizer, prompt, max_length, temperature, eos_token_id):
    import mlx.core as mx
    from mlx_lm.generate import generate_step
    from mlx_lm.sample_utils import make_sampler

    action_ids = []
    sampler = make_sampler(temperature)
    max_tokens = max_length - len(prompt)
    for token, _ in generate_step(mx.array(prompt), model, max_tokens=max_tokens, sampler=sampler):
        # mlx-lm 0.31+ yields Python ints; older releases yield scalar MLX arrays.
        token_id = int(token.item()) if hasattr(token, "item") else int(token)
        action_ids.append(token_id)
        if token_id == eos_token_id:
            break
    if not action_ids:
        raise ValueError("GRPO generation produced no response token.")
    response_ids = action_ids[:-1] if action_ids[-1] == eos_token_id else action_ids
    return action_ids, tokenizer.decode(response_ids)


def _sample_groups(model, tokenizer, rows, group_size, max_length, temperature, seed, eos_token_id, rewarder=None):
    import mlx.core as mx

    mx.random.seed(seed & 0xFFFFFFFF)
    rewarder = rewarder or RewardFunction()
    groups = []
    for index, row in enumerate(rows):
        prompt, expected = row[0], row[1]
        prompt_text = row[2] if len(row) > 2 else tokenizer.decode(prompt)
        group = []
        for _ in range(group_size):
            action_ids, response = _sample_response(model, tokenizer, prompt, max_length, temperature, eos_token_id)
            group.append({
                "sequence": prompt + action_ids,
                "promptLength": len(prompt),
                "reward": rewarder.score(index, prompt_text, expected, response),
            })
        groups.append(group)
    return groups


def _valid_gradients(loss, gradients):
    import mlx.core as mx
    from mlx.utils import tree_flatten

    values = [value for _, value in tree_flatten(gradients)]
    if not values:
        raise ValueError("GRPO produced no trainable LoRA gradients.")
    mx.eval(loss, *values)
    loss_value = float(loss.item())
    if not math.isfinite(loss_value):
        raise ValueError("GRPO produced a non-finite loss; no update was applied.")
    squared_norm = 0.0
    for value in values:
        if not bool(mx.all(mx.isfinite(value)).item()):
            raise ValueError("GRPO produced a non-finite gradient; no update was applied.")
        squared_norm += float(mx.sum(value.astype(mx.float32) * value.astype(mx.float32)).item())
    norm = math.sqrt(squared_norm)
    if not math.isfinite(norm):
        raise ValueError("GRPO produced a non-finite gradient norm; no update was applied.")
    if norm <= 1e-12:
        raise ValueError("GRPO produced zero gradients despite reward variation; no update was applied.")
    return loss_value, norm


def _make_update_batch(groups, variant="grpo"):
    """Flatten usable samples into one update; returns (sequences, lengths, advantages, rewards, filtered).

    DAPO's dynamic filtering additionally drops prompts whose whole group is correct (reward 1 everywhere), because
    those groups carry no signal even when a script's partial rewards differ slightly. Every variant drops groups
    whose rewards are uniform.
    """
    sequences, prompt_lengths, advantages, rewards = [], [], [], []
    filtered = 0
    for group in groups:
        rewards_in_group = [sample["reward"] for sample in group]
        rewards.extend(rewards_in_group)
        if variant == "dapo" and min(rewards_in_group) >= 1.0 - 1e-12:
            filtered += 1
            continue
        relative = variant_advantages(rewards_in_group, variant)
        if relative is None:
            filtered += 1
            continue
        for sample, advantage in zip(group, relative):
            sequences.append(sample["sequence"])
            prompt_lengths.append(sample["promptLength"])
            advantages.append(advantage)
    return sequences, prompt_lengths, advantages, rewards, filtered


def _evaluate(model, tokenizer, rows, group_size, max_length, temperature, seed, eos_token_id, limit, rewarder=None):
    if limit == 0:
        return None
    chosen = rows[:limit] if limit > 0 else rows
    if not chosen:
        return None
    groups = _sample_groups(model, tokenizer, chosen, group_size, max_length, temperature, seed, eos_token_id, rewarder)
    return sum(sample["reward"] for group in groups for sample in group) / sum(len(group) for group in groups)


def train_grpo(args, model, tokenizer, train_set, valid_set, callback, total_iterations, start_iteration=0, exact_state=None):
    import mlx.core as mx
    import mlx.nn as nn
    import numpy as np
    from orvlet_gradient_training import build_optimizer
    from orvlet_training_modes import configure_trainable

    mx.random.seed(args.seed)
    configure_trainable(args, model, "grpo")
    model.eval()
    directory = Path(args.adapter_path)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "adapter_config.json").write_text(json.dumps(vars(args), indent=2), encoding="utf-8")

    group_size = int(args.grpo_group_size)
    temperature = float(args.grpo_temperature)
    clip_epsilon = float(args.grpo_clip_epsilon)
    clip_epsilon_high = float(getattr(args, "grpo_clip_epsilon_high", DAPO_CLIP_EPSILON_HIGH))
    kl_coefficient = float(args.grpo_kl_coefficient)
    epochs = int(args.grpo_epochs)
    variant = str(getattr(args, "grpo_variant", "grpo"))
    if variant not in VARIANTS:
        raise ValueError("grpoVariant must be one of %s." % ", ".join(VARIANTS))
    if variant == "dapo" and not clip_epsilon <= clip_epsilon_high:
        raise ValueError("DAPO's upper clip bound must be at least grpoClipEpsilon.")
    data_dir = getattr(args, "data", None)
    rewarder = RewardFunction(Path(data_dir) if data_dir is not None else None, getattr(args, "grpo_verifier", None))
    if rewarder.scorer is not None:
        # The verifier runs as a child process; the worker closes it when the job ends, whatever the exit path.
        import atexit

        atexit.register(rewarder.close)
    eos_token_id = tokenizer.eos_token_id
    if eos_token_id is None:
        raise ValueError("GRPO requires a tokenizer with an end-of-sequence token.")
    protect_eos_tokens = bool(getattr(args, "protect_eos_tokens", True))
    configured_eos = getattr(args, "eos_token_ids", None)
    if configured_eos is None:
        tokenizer_eos = getattr(tokenizer, "eos_token_ids", None)
        eos_token_ids = _normalize_eos_token_ids(tokenizer_eos if tokenizer_eos else (eos_token_id,))
    else:
        eos_token_ids = _normalize_eos_token_ids(configured_eos)
    headroom_p1 = getattr(args, "rl_headroom_pass_at_1", None)
    headroom_pk = getattr(args, "rl_headroom_pass_at_k", None)
    if headroom_p1 is not None and headroom_pk is not None:
        gate = precheck_rl_headroom(
            headroom_p1,
            headroom_pk,
            k=int(getattr(args, "rl_headroom_k", 8)),
            min_headroom=float(getattr(args, "rl_min_headroom", DEFAULT_RL_MIN_HEADROOM)),
        )
        if not gate["allowed"]:
            return {
                "iteration": start_iteration,
                "updates": 0,
                "stopReason": "route_to_distillation",
                "recommendation": gate["recommendation"],
                "headroomGate": gate,
            }
    if len(train_set) < args.batch_size:
        raise ValueError("GRPO needs at least one full batch of completion prompts.")

    def loss_fn(current_model, token_array, old_logps, reference_logps, masks, advantages):
        from orvlet_fused_head import fused_selected_logps

        # Row 2700: tile the head projection; fall back only when the head is not a dense matrix.
        selected = fused_selected_logps(current_model, token_array, temperature)
        if selected is None:
            logits = current_model(token_array[:, :-1]).astype(mx.float32) / temperature
            log_probabilities = log_softmax(logits)
            selected = mx.take_along_axis(log_probabilities, token_array[:, 1:, None], axis=-1).squeeze(-1)
        return grpo_objective(
            selected,
            old_logps,
            reference_logps,
            masks,
            advantages,
            clip_epsilon,
            kl_coefficient,
            variant=variant,
            clip_epsilon_high=clip_epsilon_high if variant == "dapo" else None,
            protect_eos_tokens=protect_eos_tokens,
            eos_token_ids=eos_token_ids,
            target_tokens=token_array[:, 1:],
        )

    optimizer = build_optimizer(args)
    loss_and_grad = nn.value_and_grad(model, loss_fn)
    update_count = 0
    started = time.monotonic()
    trained_tokens_total = 0
    uniform_limit = int(getattr(args, "grpo_uniform_batch_limit", 8))
    if not 1 <= uniform_limit <= 64:
        raise ValueError("grpoUniformBatchLimit must be from 1 to 64.")
    consecutive_uniform = 0
    skipped_batches = 0
    last_iteration = start_iteration
    if exact_state is not None and exact_state.enabled:
        # Exact resume: the prompt order and sampling stream are pure functions of ``seed + iteration``, so
        # only the optimizer and these loop counters need restoring (specs/train-and-export.md).
        exact_state.optimizer = optimizer
        exact_state.model = model
        exact_state.batches_per_epoch = max(1, len(train_set) // max(1, int(args.batch_size)))
        exact_state.extra_provider = lambda: {
            "updateCount": update_count,
            "consecutiveUniform": consecutive_uniform,
            "skippedBatches": skipped_batches,
            "trainedTokensTotal": trained_tokens_total,
        }
        if exact_state.resume_request is not None:
            exact_state.apply_resume_request(optimizer, model)
            if exact_state.restored:
                saved = exact_state.restored_extra
                update_count = int(saved.get("updateCount", 0))
                consecutive_uniform = int(saved.get("consecutiveUniform", 0))
                skipped_batches = int(saved.get("skippedBatches", 0))
                trained_tokens_total = int(saved.get("trainedTokensTotal", exact_state.trained_tokens))
    for local_iteration in range(1, args.iters + 1):
        iteration = start_iteration + local_iteration
        order = np.random.default_rng(args.seed + iteration).permutation(len(train_set))[:args.batch_size]
        prompt_batch = [train_set[int(index)] for index in order]
        groups = _sample_groups(
            model,
            tokenizer,
            prompt_batch,
            group_size,
            args.max_seq_length,
            temperature,
            args.seed + iteration,
            eos_token_id,
            rewarder,
        )
        sequences, prompt_lengths, advantages, rewards, filtered_groups = _make_update_batch(groups, variant)
        last_iteration = iteration
        if not sequences:
            # Zero advantage everywhere: standard GRPO applies no update for this batch.
            consecutive_uniform += 1
            skipped_batches += 1
            elapsed = time.monotonic() - started
            callback.on_grpo_loss_report({
                "iteration": iteration,
                "train_loss": None,
                "train_reward": sum(rewards) / len(rewards),
                "gradient_norm": None,
                "skipped_batches": skipped_batches,
                "filtered_groups": filtered_groups,
                "grpo_variant": variant,
                "learning_rate": args.learning_rate,
                "iterations_per_second": local_iteration / max(1e-9, elapsed),
                "tokens_per_second": trained_tokens_total / max(1e-9, elapsed),
                "trained_tokens": trained_tokens_total,
                "elapsed_seconds": elapsed,
                "active_memory_bytes": mx.get_active_memory(),
                "peak_memory_bytes": mx.get_peak_memory(),
            })
            if consecutive_uniform >= uniform_limit:
                if update_count == 0:
                    raise ValueError(
                        f"Every GRPO prompt group had identical rewards for {uniform_limit} consecutive batches "
                        "before any update. Add prompts with answer diversity, or raise the temperature or group size."
                    )
                return {"iteration": iteration, "updates": update_count, "stopReason": "noRewardVariance"}
            continue
        consecutive_uniform = 0

        old_scores, masks = _detached_scores(model, sequences, prompt_lengths, temperature)
        reference_scores = _reference_scores(model, sequences, prompt_lengths, temperature)
        tokens, lengths = _padded_tokens(sequences)
        width = max(lengths)
        old_matrix = np.zeros((len(sequences), width - 1), dtype=np.float32)
        reference_matrix = np.zeros_like(old_matrix)
        mask_matrix = np.zeros((len(sequences), width - 1), dtype=np.bool_)
        for row_index, (old_row, reference_row, mask_row) in enumerate(zip(old_scores, reference_scores, masks)):
            old_matrix[row_index, :len(old_row)] = old_row
            reference_matrix[row_index, :len(reference_row)] = reference_row
            mask_matrix[row_index, :len(mask_row)] = mask_row
        old_logps = mx.array(old_matrix)
        reference_logps = mx.array(reference_matrix)
        token_masks = mx.array(mask_matrix)
        advantage_array = mx.array(advantages, dtype=mx.float32)
        token_array = mx.array(tokens)
        gradient_norms = []
        for _ in range(epochs):
            loss, gradients = loss_and_grad(
                model,
                token_array,
                old_logps,
                reference_logps,
                token_masks,
                advantage_array,
            )
            loss_value, gradient_norm = _valid_gradients(loss, gradients)
            gradient_norms.append(gradient_norm)
            optimizer.update(model, gradients)
            mx.eval(model.parameters(), optimizer.state)
            update_count += 1

        trained_tokens = sum(
            len(sequence) - prompt_length
            for sequence, prompt_length in zip(sequences, prompt_lengths)
        )
        trained_tokens_total += trained_tokens
        mean_reward = sum(rewards) / len(rewards)
        elapsed = time.monotonic() - started
        callback.on_grpo_loss_report({
            "iteration": iteration,
            "train_loss": loss_value,
            "train_reward": mean_reward,
            "gradient_norm": sum(gradient_norms) / len(gradient_norms),
            "skipped_batches": skipped_batches,
            "filtered_groups": filtered_groups,
            "grpo_variant": variant,
            "learning_rate": args.learning_rate,
            "iterations_per_second": local_iteration / max(1e-9, elapsed),
            "tokens_per_second": trained_tokens_total / max(1e-9, elapsed),
            "trained_tokens": trained_tokens_total,
            "elapsed_seconds": elapsed,
            "active_memory_bytes": mx.get_active_memory(),
            "peak_memory_bytes": mx.get_peak_memory(),
        })

        if valid_set and (iteration % max(1, args.steps_per_eval) == 0 or local_iteration == args.iters):
            validation_limit = (
                len(valid_set)
                if args.val_batches < 0
                else min(len(valid_set), args.val_batches * args.batch_size)
            )
            valid_reward = _evaluate(
                model,
                tokenizer,
                valid_set,
                group_size,
                args.max_seq_length,
                temperature,
                args.seed + iteration + 0x5F3759DF,
                eos_token_id,
                validation_limit,
                rewarder,
            )
            if valid_reward is not None:
                callback.on_grpo_validation_report({"iteration": iteration, "valid_reward": valid_reward})

    if update_count == 0:
        raise ValueError("GRPO completed without applying an optimizer update.")
    return {"iteration": last_iteration, "updates": update_count, "stopReason": None}
