# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""DT-LoRA rank split, phase schedule and gradient mask (specs/train-dt-lora-rank-allocation-row-2003.md)."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import mlx.core as mx

import orvlet_dt_lora as dt


class SplitTest(unittest.TestCase):
    def test_split_keeps_total_rank(self):
        self.assertEqual(dt.split_rank(8, 3), (3, 5))
        self.assertEqual(dt.split_rank(2, 1), (1, 1))

    def test_refuses_empty_branch(self):
        for rank, stable in ((1, 1), (4, 4), (4, 5), (4, 0), (4, -1)):
            with self.assertRaises(ValueError):
                dt.split_rank(rank, stable)

    def test_refuses_non_integer(self):
        with self.assertRaises(ValueError):
            dt.split_rank(4, 1.5)
        with self.assertRaises(ValueError):
            dt.split_rank(True, 1)


class PlanTest(unittest.TestCase):
    def test_rounds_to_a_non_empty_two_phase_schedule(self):
        plan = dt.plan(8, 3, 0.5, 7)
        self.assertEqual(plan["stableSteps"], 4)
        self.assertEqual(plan["dynamicSteps"], 3)
        self.assertEqual(plan["stableRank"] + plan["dynamicRank"], plan["rank"])

    def test_clamps_both_phases_even_at_the_extremes(self):
        low = dt.plan(4, 2, 0.1, 2)
        high = dt.plan(4, 2, 0.9, 2)
        self.assertEqual((low["stableSteps"], low["dynamicSteps"]), (1, 1))
        self.assertEqual((high["stableSteps"], high["dynamicSteps"]), (1, 1))

    def test_refuses_one_iteration(self):
        with self.assertRaises(ValueError):
            dt.plan(4, 2, 0.5, 1)

    def test_fraction_bounds(self):
        for fraction in (0.0, 0.05, 0.95, 1.0):
            with self.assertRaises(ValueError):
                dt.plan(4, 2, fraction, 10)

    def test_values_object_admits_default_fraction_and_refuses_unknown_fields(self):
        plan = dt.plan_from_values(4, {"stableRank": 2}, 10)
        self.assertEqual(plan["stableFraction"], dt.STABLE_FRACTION_DEFAULT)
        with self.assertRaises(ValueError):
            dt.plan_from_values(4, {"stableRank": 2, "dynamicRank": 2}, 10)
        with self.assertRaises(ValueError):
            dt.plan_from_values(4, {}, 10)

    def test_hyperparameters_refuse_other_loops(self):
        base = {"dtLora": {"stableRank": 2}, "rank": 4, "method": "sft", "fineTuneType": "lora"}
        self.assertIsNotNone(dt.plan_from_hp(dict(base), 10))
        for change in ({"method": "dpo"}, {"fineTuneType": "dora"}, {"fineTuneType": "full"}, {"sequencePacking": True}):
            with self.assertRaises(ValueError):
                dt.plan_from_hp({**base, **change}, 10)

    def test_plain_lora_has_no_plan(self):
        self.assertIsNone(dt.plan_from_hp({"rank": 4, "method": "sft", "fineTuneType": "lora"}, 10))


class MaskTest(unittest.TestCase):
    def setUp(self):
        self.plan = dt.plan(4, 2, 0.5, 10)

    def test_stable_then_dynamic_rows(self):
        self.assertEqual(dt.branch_mask(self.plan, 1), [1.0, 1.0, 0.0, 0.0])
        self.assertEqual(dt.branch_mask(self.plan, 5), [1.0, 1.0, 0.0, 0.0])
        self.assertEqual(dt.branch_mask(self.plan, 6), [0.0, 0.0, 1.0, 1.0])
        self.assertEqual(dt.branch_mask(self.plan, 10), [0.0, 0.0, 1.0, 1.0])

    def test_masks_the_frozen_rank_rows_and_leaves_the_active_branch_exact(self):
        a = mx.arange(6 * 4, dtype=mx.float32).reshape(6, 4)
        b = mx.arange(4 * 5, dtype=mx.float32).reshape(4, 5)
        untouched = mx.ones((3, 3))
        gradients = {
            "model.layers.0.self_attn.q_proj.lora_a": a,
            "model.layers.0.self_attn.q_proj.lora_b": b,
            "model.layers.0.self_attn.q_proj.bias": untouched,
        }
        masked = dt.mask_gradients(gradients, dt.mask_tensor(self.plan, 1))
        from mlx.utils import tree_flatten

        masked = dict(tree_flatten(masked))
        self.assertTrue(mx.array_equal(masked["model.layers.0.self_attn.q_proj.lora_a"][:, :2], a[:, :2]))
        self.assertTrue(mx.array_equal(masked["model.layers.0.self_attn.q_proj.lora_b"][:2, :], b[:2, :]))
        self.assertEqual(float(mx.max(mx.abs(masked["model.layers.0.self_attn.q_proj.lora_a"][:, 2:]))), 0.0)
        self.assertEqual(float(mx.max(mx.abs(masked["model.layers.0.self_attn.q_proj.lora_b"][2:, :]))), 0.0)
        self.assertTrue(mx.array_equal(masked["model.layers.0.self_attn.q_proj.bias"], untouched))

        residual = dt.mask_gradients(gradients, dt.mask_tensor(self.plan, 6))
        residual = dict(tree_flatten(residual))
        self.assertEqual(float(mx.max(mx.abs(residual["model.layers.0.self_attn.q_proj.lora_a"][:, :2]))), 0.0)
        self.assertEqual(float(mx.max(mx.abs(residual["model.layers.0.self_attn.q_proj.lora_b"][:2, :]))), 0.0)
        self.assertTrue(mx.array_equal(residual["model.layers.0.self_attn.q_proj.lora_a"][:, 2:], a[:, 2:]))

    def test_plain_lora_mask_leaves_every_tensor_unchanged(self):
        value = mx.arange(4 * 3, dtype=mx.float32).reshape(4, 3)
        gradients = {"model.layers.0.mlp.down_proj.lora_a": value}
        self.assertIsNone(dt.mask_tensor(None, 1))
        masked = dt.mask_gradients(gradients, dt.mask_tensor(None, 1))
        self.assertTrue(mx.array_equal(masked["model.layers.0.mlp.down_proj.lora_a"], value))

    def test_equal_rank_parameter_count(self):
        in_dims, out_dims = 64, 48
        plain = 4 * (in_dims + out_dims)
        stable, dynamic = dt.split_rank(4, 2)
        split = stable * (in_dims + out_dims) + dynamic * (in_dims + out_dims)
        self.assertEqual(plain, split)


if __name__ == "__main__":
    unittest.main()
