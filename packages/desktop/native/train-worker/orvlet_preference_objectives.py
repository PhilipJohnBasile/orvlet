# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Preference objectives beyond DPO (row 2794, specs/train-preference-objectives-row2794.md).

Every function takes the summed answer log probabilities of the chosen and rejected answers of each pair, their
answer token counts, and (for the reference-based objectives) the frozen base model's scores. All of them are
implemented from the published formulas (IPO, SimPO, ORPO, CPO, KTO) with MLX operations only.
"""
import mlx.core as mx

OBJECTIVES = ("dpo", "ipo", "simpo", "orpo", "kto", "cpo")
# Objectives that need the frozen reference model's scores; the others never read them.
REFERENCE_BASED = ("dpo", "ipo", "kto")
SIMPO_MARGIN = 0.5      # gamma: the target reward margin of SimPO
ORPO_WEIGHT = 0.1       # lambda: weight of the odds-ratio term next to the chosen-answer NLL
CPO_NLL_WEIGHT = 1.0    # weight of the chosen-answer NLL next to the contrastive term


def _log_sigmoid(x):
    return -mx.logaddexp(mx.zeros_like(x), -x)


def _log1m_exp(x):
    """log(1 - exp(x)) for x < 0, kept finite near zero."""
    return mx.log1p(-mx.exp(mx.minimum(x, -1e-6)))


def objective_loss(name, chosen, rejected, chosen_ref, rejected_ref, chosen_tokens, rejected_tokens, beta):
    """Mean loss over the pairs for objective ``name``."""
    if name not in OBJECTIVES:
        raise ValueError("Unknown preference objective %r; choose one of %s." % (name, ", ".join(OBJECTIVES)))
    if name == "dpo":
        margin = beta * ((chosen - chosen_ref) - (rejected - rejected_ref))
        return mx.logaddexp(mx.zeros_like(margin), -margin).mean()
    if name == "ipo":
        # IPO: regress the log-ratio margin to 1/(2*beta) instead of pushing it without bound.
        margin = (chosen - chosen_ref) - (rejected - rejected_ref)
        return ((margin - 1.0 / (2.0 * beta)) ** 2).mean()
    avg_chosen = chosen / mx.maximum(chosen_tokens, 1)
    avg_rejected = rejected / mx.maximum(rejected_tokens, 1)
    if name == "simpo":
        # SimPO: reference-free, length-normalised reward with a target margin.
        return (-_log_sigmoid(beta * (avg_chosen - avg_rejected) - SIMPO_MARGIN)).mean()
    if name == "orpo":
        # ORPO: chosen-answer NLL plus the log odds-ratio term, no reference model.
        log_odds = (avg_chosen - avg_rejected) - (_log1m_exp(avg_chosen) - _log1m_exp(avg_rejected))
        return (-avg_chosen + ORPO_WEIGHT * -_log_sigmoid(log_odds)).mean()
    if name == "cpo":
        # CPO: contrastive term without reference plus the chosen-answer NLL.
        return (-_log_sigmoid(beta * (chosen - rejected)) + CPO_NLL_WEIGHT * -avg_chosen).mean()
    # KTO (paired form): chosen and rejected answers are judged against a batch reference point z.
    ratio_chosen = chosen - chosen_ref
    ratio_rejected = rejected - rejected_ref
    z = mx.stop_gradient(mx.maximum(mx.mean(mx.concatenate([ratio_chosen, ratio_rejected])), 0.0))
    loss_chosen = 1.0 - mx.sigmoid(beta * (ratio_chosen - z))
    loss_rejected = 1.0 - mx.sigmoid(beta * (z - ratio_rejected))
    return (loss_chosen + loss_rejected).mean()
