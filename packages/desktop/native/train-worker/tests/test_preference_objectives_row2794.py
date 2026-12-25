# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Preference objectives (row 2794): formulas against hand computation, and a short real training run per objective."""
import math
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import mlx.core as mx
import mlx.nn as nn
import mlx.optimizers as optim
from mlx.utils import tree_map
from mlx_lm.models.llama import Model, ModelArgs

import orvlet_dpo as dpo
import orvlet_preference_objectives as po


def sigmoid(x):
    return 1 / (1 + math.exp(-x))


def logsig(x):
    return math.log(sigmoid(x))


class FormulaTest(unittest.TestCase):
    c, r = mx.array([-4.0]), mx.array([-9.0])
    cr, rr = mx.array([-5.0]), mx.array([-7.0])
    ct, rt = mx.array([4.0]), mx.array([3.0])

    def loss(self, name, beta=0.5):
        return float(po.objective_loss(name, self.c, self.r, self.cr, self.rr, self.ct, self.rt, beta).item())

    def test_dpo_ipo(self):
        margin = (-4 + 5) - (-9 + 7)  # 3
        self.assertAlmostEqual(self.loss("dpo"), -logsig(0.5 * margin), places=5)
        self.assertAlmostEqual(self.loss("ipo"), (margin - 1 / (2 * 0.5)) ** 2, places=4)

    def test_simpo(self):
        a, b = -4 / 4, -9 / 3
        self.assertAlmostEqual(self.loss("simpo"), -logsig(0.5 * (a - b) - po.SIMPO_MARGIN), places=5)

    def test_orpo(self):
        a, b = -4 / 4, -9 / 3
        odds = (a - b) - (math.log(1 - math.exp(a)) - math.log(1 - math.exp(b)))
        self.assertAlmostEqual(self.loss("orpo"), -a + po.ORPO_WEIGHT * -logsig(odds), places=4)

    def test_cpo(self):
        a = -4 / 4
        self.assertAlmostEqual(self.loss("cpo"), -logsig(0.5 * (-4 - -9)) + po.CPO_NLL_WEIGHT * -a, places=5)

    def test_kto(self):
        rc, rr = (-4 + 5), (-9 + 7)
        z = max(0.0, (rc + rr) / 2)
        self.assertAlmostEqual(self.loss("kto"), (1 - sigmoid(0.5 * (rc - z))) + (1 - sigmoid(0.5 * (z - rr))), places=5)

    def test_unknown_objective_is_refused(self):
        with self.assertRaises(ValueError):
            self.loss("ppo")

    def test_reference_free_objectives_ignore_the_reference(self):
        for name in ("simpo", "orpo", "cpo"):
            moved = float(po.objective_loss(name, self.c, self.r, self.cr + 100, self.rr - 100, self.ct, self.rt, 0.5).item())
            self.assertAlmostEqual(moved, self.loss(name), places=6, msg=name)
        for name in po.REFERENCE_BASED:
            moved = float(po.objective_loss(name, self.c, self.r, self.cr + 100, self.rr - 100, self.ct, self.rt, 0.5).item())
            self.assertNotAlmostEqual(moved, self.loss(name), places=3, msg=name)


class RunTest(unittest.TestCase):
    """A short real training run on a tiny model with a fixed pair: each objective lowers its loss and widens the margin."""

    def model(self):
        mx.random.seed(3)
        model = Model(ModelArgs(model_type="llama", hidden_size=32, num_hidden_layers=2, intermediate_size=64,
                                num_attention_heads=4, num_key_value_heads=4, rms_norm_eps=1e-5, vocab_size=64))
        mx.eval(model.parameters())
        return model

    def batch(self):
        prompt = [5, 6, 7]
        chosen = prompt + [10, 11, 12, 13]
        rejected = prompt + [20, 21, 22, 23, 24]
        width = max(len(chosen), len(rejected))
        tokens = mx.array([chosen + [0] * (width - len(chosen)), rejected + [0] * (width - len(rejected))])
        offsets = mx.array([3, 3])
        lengths = mx.array([len(chosen), len(rejected)])
        return tokens, offsets, lengths

    def test_every_objective_trains(self):
        for name in po.OBJECTIVES:
            model = self.model()
            tokens, offsets, lengths = self.batch()
            reference, _ = dpo.answer_logps(model, tokens, offsets, lengths)
            metadata = (offsets, lengths, mx.stop_gradient(reference))

            def margin():
                scores, _ = dpo.answer_logps(model, tokens, offsets, lengths)
                return float((scores[0] / (lengths[0] - offsets[0]) - scores[1] / (lengths[1] - offsets[1])).item())

            def objective(m):
                return dpo.preference_loss(m, tokens, metadata, 0.5, name)[0]

            first = float(objective(model).item())
            before = margin()
            optimizer = optim.Adam(learning_rate=3e-3)
            grad = nn.value_and_grad(model, lambda m: objective(m))
            for _ in range(40):
                value, grads = grad(model)
                optimizer.update(model, grads)
                mx.eval(model.parameters(), optimizer.state, value)
            last = float(objective(model).item())
            self.assertTrue(math.isfinite(last), name)
            self.assertLess(last, first, "%s: loss %.4f -> %.4f" % (name, first, last))
            self.assertGreater(margin(), before, "%s: chosen minus rejected per-token margin should grow" % name)

    def test_dpo_path_is_unchanged(self):
        model = self.model()
        tokens, offsets, lengths = self.batch()
        reference, _ = dpo.answer_logps(model, tokens, offsets, lengths)
        metadata = (offsets, lengths, mx.array([float(reference[0].item()) - 1.0, float(reference[1].item()) + 1.0]))
        legacy = float(dpo.preference_loss(model, tokens, metadata, 0.1)[0].item())
        named = float(dpo.preference_loss(model, tokens, metadata, 0.1, "dpo")[0].item())
        self.assertEqual(legacy, named)


if __name__ == "__main__":
    unittest.main()
