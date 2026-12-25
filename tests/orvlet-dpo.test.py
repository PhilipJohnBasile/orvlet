# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Independent numerical checks of preference loss and answer masking; no model download."""
import importlib.util
import math
from pathlib import Path
import unittest

import mlx.core as mx

spec = importlib.util.spec_from_file_location("orvlet_dpo", Path(__file__).parents[1] / "packages/desktop/native/train-worker/orvlet_dpo.py")
dpo = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dpo)


class PreferenceLossTests(unittest.TestCase):
    def test_reference_policy_has_log_two_loss_and_preference_improves_it(self):
        tokens = mx.array([[0, 1, 2], [0, 1, 3]])
        offsets, lengths = mx.array([2, 2]), mx.array([3, 3])
        uniform = lambda _: mx.zeros((2, 2, 4))
        refs, count = dpo.answer_logps(uniform, tokens, offsets, lengths)
        loss, _ = dpo.preference_loss(uniform, tokens, (offsets, lengths, refs), beta=0.1)
        self.assertAlmostEqual(loss.item(), math.log(2), places=6)
        self.assertEqual(count.item(), 2)
        logits = mx.array([[[0., 0., 0., 0.], [0., 0., 4., 0.]], [[0., 0., 0., 0.], [0., 0., 0., -4.]]])
        improved, _ = dpo.preference_loss(lambda _: logits, tokens, (offsets, lengths, refs), beta=0.1)
        self.assertLess(improved.item(), loss.item())

    def test_prompt_and_padding_never_contribute(self):
        tokens = mx.array([[0, 1, 2, 0]])
        offsets, lengths = mx.array([2]), mx.array([3])
        base, _ = dpo.answer_logps(lambda _: mx.zeros((1, 3, 4)), tokens, offsets, lengths)
        modified = mx.array([[[100., -100., 50., 3.], [0., 0., 0., 0.], [-50., 100., 2., 3.]]])
        score, count = dpo.answer_logps(lambda _: modified, tokens, offsets, lengths)
        self.assertAlmostEqual(base.item(), score.item(), places=6)
        self.assertEqual(count.item(), 1)

    def test_pair_batches_keep_reference_order_and_answer_offsets(self):
        data = [((([1, 2, 3]), ([1, 2, 4, 5])), 2, [-3.0, -4.0])]
        tokens, (offsets, lengths, refs) = next(dpo.iterate_pairs(data, 1, 64))
        self.assertEqual(tokens.tolist(), [[1, 2, 3, 0], [1, 2, 4, 5]])
        self.assertEqual(offsets.tolist(), [2, 2])
        self.assertEqual(lengths.tolist(), [3, 4])
        self.assertEqual(refs.tolist(), [-3.0, -4.0])


if __name__ == "__main__":
    unittest.main()
