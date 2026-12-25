# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Row 2700: fused tiled head scoring equals the full-logits path in value and gradient; peak memory is measured."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import mlx.core as mx
import mlx.nn as nn
from mlx.utils import tree_flatten
from mlx_lm.models.llama import Model, ModelArgs

import orvlet_dpo as dpo
from orvlet_fused_head import fused_selected_logps, tiled_token_logps


def small_model(vocab, tie=False):
    mx.random.seed(3)
    model = Model(ModelArgs(model_type="llama", hidden_size=32, num_hidden_layers=1, intermediate_size=64,
                            num_attention_heads=2, rms_norm_eps=1e-5, vocab_size=vocab, num_key_value_heads=2,
                            tie_word_embeddings=tie))
    mx.eval(model.parameters())
    return model


class FusedHead(unittest.TestCase):
    def batch(self, vocab, length=40):
        mx.random.seed(5)
        tokens = mx.random.randint(0, vocab, (4, length))
        return tokens, mx.array([5, 7, 5, 9]), mx.array([length - 2, length, length - 5, length])

    def test_values_and_gradients_match_full_logits(self):
        for tie in (False, True):
            model = small_model(512, tie)
            tokens, offsets, lengths = self.batch(512)

            def loss(fused):
                return lambda m: dpo.answer_logps(m, tokens, offsets, lengths, fused)[0].sum()

            full, full_grad = nn.value_and_grad(model, loss(False))(model)
            fused, fused_grad = nn.value_and_grad(model, loss(True))(model)
            mx.eval(full, fused, full_grad, fused_grad)
            self.assertTrue(mx.allclose(full, fused, rtol=1e-4, atol=1e-3).item(), (tie, full.item(), fused.item()))
            for (name, a), (_, b) in zip(tree_flatten(full_grad), tree_flatten(fused_grad)):
                self.assertTrue(mx.allclose(a, b, rtol=1e-3, atol=1e-3).item(), (tie, name))

    def test_a_compiled_training_step_uses_the_full_path(self):
        # The DPO trainer compiles its step, and MLX refuses to evaluate a tile while it traces.
        model = small_model(512)
        tokens, offsets, lengths = self.batch(512)
        metadata = (offsets, lengths, mx.zeros((4,)))

        def step(fused):
            return nn.value_and_grad(model, lambda m, t, meta: dpo.preference_loss(m, t, meta, fused_head=fused)[0])

        compiled, compiled_grad = mx.compile(lambda t, meta: step(True)(model, t, meta))(tokens, metadata)
        plain, plain_grad = step(False)(model, tokens, metadata)
        mx.eval(compiled, plain, compiled_grad, plain_grad)
        self.assertTrue(mx.allclose(compiled, plain, rtol=1e-4, atol=1e-4).item())
        for (name, a), (_, b) in zip(tree_flatten(compiled_grad), tree_flatten(plain_grad)):
            self.assertTrue(mx.allclose(a, b, rtol=1e-3, atol=1e-3).item(), name)

    def test_tile_size_does_not_change_the_result(self):
        mx.random.seed(1)
        hidden = mx.random.normal((2, 37, 16))
        weight = mx.random.normal((300, 16))
        targets = mx.random.randint(0, 300, (2, 37))
        head = lambda x, w=None: x @ (weight if w is None else w).T
        reference = tiled_token_logps(head, hidden, targets, tile=1000)
        for tile in (1, 7, 64):
            self.assertTrue(mx.allclose(reference, tiled_token_logps(head, hidden, targets, tile=tile), atol=1e-4).item())

    def test_peak_memory_is_lower_than_full_logits(self):
        # The row's acceptance: same model and batch, the tiled path's measured peak is lower than
        # the full-logits path's. The head weight is [32768, 64], the vocabulary of a 7-8B model.
        vocab, hidden_size = 32768, 64
        mx.random.seed(11)
        weight = mx.random.normal((vocab, hidden_size)) * 0.02
        head = lambda x, w=None: x @ (weight if w is None else w).T
        peaks = {}
        for length in (4096, 8192):
            hidden = mx.random.normal((1, length, hidden_size))
            targets = mx.random.randint(0, vocab, (1, length))
            mx.eval(hidden, targets)

            def fused_loss(h):
                return tiled_token_logps(head, h, targets).sum()

            def full_loss(h):
                logits = head(h).astype(mx.float32)
                return (mx.take_along_axis(logits, targets[..., None], axis=-1)[..., 0] - mx.logsumexp(logits, axis=-1)).sum()

            # Measure each path in its own freshly cleared allocator state; memory left by the
            # previous path would otherwise be counted in the next path's peak.
            mx.clear_cache(); mx.reset_peak_memory()
            mx.eval(mx.grad(fused_loss)(hidden))
            fused_peak = mx.get_peak_memory()
            del fused_loss
            mx.clear_cache(); mx.reset_peak_memory()
            mx.eval(mx.grad(full_loss)(hidden))
            full_peak = mx.get_peak_memory()
            self.assertLess(fused_peak, full_peak, (length, fused_peak, full_peak))
            peaks[length] = (fused_peak, full_peak)
        print("peaks bytes (fused, full):", peaks)

    def test_selected_logps_match_the_full_path(self):
        model = small_model(512)
        tokens = mx.random.randint(0, 512, (3, 29))
        full = dpo.answer_logps(model, tokens, mx.array([3, 5, 7]), mx.array([29, 29, 29]))[0]
        tiled = fused_selected_logps(model, tokens, 1.0)
        self.assertIsNotNone(tiled)
        positions = mx.arange(1, tokens.shape[1])
        mask = (positions >= mx.array([3, 5, 7])[:, None]) & (positions < mx.array([29, 29, 29])[:, None])
        self.assertTrue(mx.allclose(full, (tiled * mask).sum(axis=1), rtol=1e-4, atol=1e-3).item())
        # GRPO divides logits by a temperature (0.7 by default); scaling the head matrix once must
        # give the same per-token log probabilities as the full log-softmax path.
        temperature = 0.7
        from orvlet_grpo import _token_log_probabilities
        selected, _, _ = _token_log_probabilities(model, tokens.tolist(), [3, 5, 7], temperature)
        logits = model(tokens[:, :-1]).astype(mx.float32) / temperature
        reference = mx.take_along_axis(logits - mx.logsumexp(logits, axis=-1, keepdims=True), tokens[:, 1:, None], axis=-1).squeeze(-1)
        mask = (positions[None, :] >= mx.array([3, 5, 7])[:, None]) & (positions[None, :] < mx.array([29, 29, 29])[:, None])
        reference = mx.where(mask, reference, 0.0)
        self.assertTrue(mx.allclose(selected, reference, rtol=1e-4, atol=1e-3).item())

    def test_grpo_training_loss_gradient_matches_the_full_path(self):
        # The GRPO loop differentiates the selected log probabilities, not just the value. Same model,
        # same token batch, temperature 0.7 as the worker's default.
        model = small_model(512)
        tokens = mx.random.randint(0, 512, (3, 33))

        def loss(use_fused):
            def inner(m):
                selected = fused_selected_logps(m, tokens, 0.7) if use_fused else None
                if selected is None:
                    logits = m(tokens[:, :-1]).astype(mx.float32) / 0.7
                    selected = mx.take_along_axis(logits - mx.logsumexp(logits, axis=-1, keepdims=True), tokens[:, 1:, None], axis=-1).squeeze(-1)
                return selected.sum()
            return inner

        full, full_grad = nn.value_and_grad(model, loss(False))(model)
        fused, fused_grad = nn.value_and_grad(model, loss(True))(model)
        mx.eval(full, fused, full_grad, fused_grad)
        self.assertTrue(mx.allclose(full, fused, rtol=1e-3, atol=1e-2).item(), (full.item(), fused.item()))
        # Scaling the head matrix once (x @ (W/T).T) and dividing logits by T differ only in float32
        # rounding; the gradient tolerance is the float32 head-scoring noise, not a changed result.
        for (name, a), (_, b) in zip(tree_flatten(full_grad), tree_flatten(fused_grad)):
            self.assertTrue(mx.allclose(a, b, rtol=1e-2, atol=1e-2).item(), name)


if __name__ == "__main__":
    unittest.main()
