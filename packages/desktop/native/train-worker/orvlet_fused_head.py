# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Fused language-model-head scoring (row 2700, specs/fused-lm-head-scoring.md).

Per-token log-probabilities of the target tokens are computed tile by tile over the sequence
positions. Each tile projects its hidden states through the head, takes the log-sum-exp and gathers
the target logit, then evaluates that small result before the next tile starts. The full
[batch, positions, vocab] logits tensor is never built, and autograd never holds more than one tile
of logits: the measured peak at 4096 positions x 32768 vocabulary is below the full-logits path
(`tests/test_fused_head_row2700.py`).
"""
import mlx.core as mx
import mlx.nn as nn

# Small enough that one tile's logits stay small next to the model's own weights; the measured peak
# at 4096x32768 is 0.67 GB at 16 versus 1.09 GB for the full-logits path (32 and 128 are close).
DEFAULT_TILE = 16


def _tile_logps(project, hidden, targets):
    logits = project(hidden).astype(mx.float32)
    chosen = mx.take_along_axis(logits, targets[..., None], axis=-1)[..., 0]
    return chosen - mx.logsumexp(logits, axis=-1)


def tiled_token_logps(head, hidden, targets, tile=DEFAULT_TILE, temperature=1.0, weight=None):
    """log p(target | context) for every position: `hidden` [B, T, D], `targets` [B, T] -> [B, T].

    `head(x)` projects to the vocabulary. A trainable dense head can instead pass its `weight`
    [V, D] here and `head(x, weight)` is called with it; a frozen or quantized head (LoRA training)
    is closed over and takes no gradient. Every tile is evaluated before the next one is built, so
    the backward tape holds one tile rather than the whole sequence's logits.
    """
    if tile < 1:
        raise ValueError("tile must be at least 1")
    # Scaling the head matrix once keeps the per-tile graph to one logits array. Dividing each tile
    # by the temperature instead makes autograd retain a second full tile and doubles the peak.
    scaled = weight / temperature if weight is not None and temperature != 1.0 else weight
    pieces = []
    for start in range(0, hidden.shape[1], tile):
        chunk_targets = mx.stop_gradient(targets[:, start:start + tile])
        chunk = hidden[:, start:start + tile]
        if scaled is not None:
            project = lambda x: x @ scaled.T
        elif temperature == 1.0:
            project = head
        else:
            project = lambda x: head(x) / temperature
        logps = _tile_logps(project, chunk, chunk_targets)
        mx.eval(logps)
        pieces.append(logps)
    return mx.concatenate(pieces, axis=1)


def head_weight(model):
    """The dense [V, D] matrix of an mlx-lm causal model's head, or None when it is not dense.

    A separate `lm_head` and a tied embedding both expose `.weight` for a plain Linear/Embedding.
    A quantized or LoRA-wrapped head does not, and the caller then keeps the full-logits path.
    """
    backbone = model.model
    tied = bool(getattr(model.args, "tie_word_embeddings", False)) or not hasattr(model, "lm_head")
    owner = backbone.embed_tokens if tied else model.lm_head
    return owner.weight if isinstance(owner, (nn.Linear, nn.Embedding)) and "bias" not in owner else None


def _traced(tokens):
    """True inside `mx.compile`, where MLX refuses to evaluate anything.

    Tiling only saves memory because each tile is evaluated before the next one is built, so a
    compiled training step has nothing to gain from it and uses the full-logits path.
    """
    try:
        mx.eval(tokens[:1, :1] + 0)
    except ValueError as error:
        if "function transformations" not in str(error):
            raise
        return True
    return False


def fused_answer_logps(model, tokens, offsets, lengths, tile=DEFAULT_TILE):
    """Drop-in for `orvlet_dpo.answer_logps` that never builds the full logits tensor.

    Returns None when the head is not a dense matrix or the call is being compiled; the caller then
    uses the full-logits path.
    """
    weight = head_weight(model)
    if weight is None or _traced(tokens):
        return None
    hidden = model.model(tokens[:, :-1])
    token_logps = tiled_token_logps(lambda x: x @ weight.T, hidden, tokens[:, 1:], tile, weight=weight)
    positions = mx.arange(1, tokens.shape[1])
    mask = (positions >= offsets[:, None]) & (positions < lengths[:, None])
    return (token_logps * mask).sum(axis=1), mask.sum()


def fused_selected_logps(model, tokens, temperature=1.0, tile=DEFAULT_TILE):
    """Per-token log p of `tokens[:, 1:]` for GRPO/RLOO, or None as in `fused_answer_logps`."""
    weight = head_weight(model)
    if weight is None or _traced(tokens):
        return None
    hidden = model.model(tokens[:, :-1])
    return tiled_token_logps(lambda x: x @ weight.T, hidden, tokens[:, 1:], tile, temperature=temperature, weight=weight)
