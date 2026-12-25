# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Shared-basis LoRA merge and held-out retention (specs/train-shared-basis-merge-row-2004.md)."""

import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orvlet_shared_basis_merge as merge


def adapter(name, a, b, scale=1.0):
    return {"name": name, "scale": scale, "tensors": {"model.layers.0.self_attn.q_proj.lora_a": a,
                                                       "model.layers.0.self_attn.q_proj.lora_b": b}}


def update(tensors, scale=1.0):
    a = tensors["model.layers.0.self_attn.q_proj.lora_a"]
    b = tensors["model.layers.0.self_attn.q_proj.lora_b"]
    return scale * (b.T @ a.T)


class MergeTest(unittest.TestCase):
    def test_full_rank_merge_equals_the_sum_of_updates(self):
        rng = np.random.default_rng(2004)
        adapters = [
            adapter("a", rng.normal(size=(6, 2)).astype(np.float32), rng.normal(size=(2, 5)).astype(np.float32), 2.0),
            adapter("b", rng.normal(size=(6, 2)).astype(np.float32), rng.normal(size=(2, 5)).astype(np.float32), 3.0),
        ]
        merged, stats = merge.merge_tensors(adapters, 4)
        expected = update(adapters[0]["tensors"], 2.0) + update(adapters[1]["tensors"], 3.0)
        self.assertEqual(stats["sharedRank"], 4)
        self.assertEqual(stats["totalRank"], 4)
        np.testing.assert_allclose(update(merged), expected, atol=2e-5)
        self.assertAlmostEqual(stats["retainedEnergy"], 1.0, places=10)

    def test_shared_basis_keeps_common_direction_and_drops_the_private_one(self):
        common = np.array([[1.0, 0.0]])
        private = np.array([[0.0, 1.0]])
        adapters = [
            adapter("common", common.T, np.array([[2.0]])),
            adapter("private", private.T, np.array([[0.1]])),
        ]
        merged, stats = merge.merge_tensors(adapters, 1)
        basis = merged["model.layers.0.self_attn.q_proj.lora_a"]
        self.assertEqual(basis.shape, (2, 1))
        self.assertAlmostEqual(abs(float(basis[0, 0])), 1.0, places=6)
        self.assertAlmostEqual(float(basis[1, 0]), 0.0, places=6)
        # The shared direction carries all energy of the common update and none of the private one.
        expected = np.array([[2.0, 0.0]])
        np.testing.assert_allclose(update(merged), expected, atol=1e-5)
        self.assertGreater(stats["retainedEnergy"], 0.0)
        self.assertLess(stats["retainedEnergy"], 1.0)

    def test_orthogonal_adapters_keep_half_the_energy_at_rank_one(self):
        adapters = [
            adapter("x", np.array([[1.0, 0.0]]).T, np.array([[1.0]])),
            adapter("y", np.array([[0.0, 1.0]]).T, np.array([[1.0]])),
        ]
        _, stats = merge.merge_tensors(adapters, 1)
        self.assertAlmostEqual(stats["retainedEnergy"], 0.5, places=6)

    def test_merged_shapes_use_the_shared_rank(self):
        rng = np.random.default_rng(1)
        adapters = [
            adapter("a", rng.normal(size=(6, 4)), rng.normal(size=(4, 5))),
            adapter("b", rng.normal(size=(6, 4)), rng.normal(size=(4, 5))),
        ]
        merged, _ = merge.merge_tensors(adapters, 3)
        self.assertEqual(merged["model.layers.0.self_attn.q_proj.lora_a"].shape, (6, 3))
        self.assertEqual(merged["model.layers.0.self_attn.q_proj.lora_b"].shape, (3, 5))

    def test_refuses_one_adapter_and_mismatched_layout(self):
        rng = np.random.default_rng(2)
        one = [adapter("a", rng.normal(size=(6, 2)), rng.normal(size=(2, 5)))]
        with self.assertRaises(ValueError):
            merge.merge_tensors(one, 1)
        two = one + [adapter("b", rng.normal(size=(6, 3)), rng.normal(size=(3, 5)))]
        with self.assertRaises(ValueError):
            merge.merge_tensors(two, 1)
        other = [adapter("a", rng.normal(size=(6, 2)), rng.normal(size=(2, 5))),
                 adapter("b", rng.normal(size=(6, 2)), rng.normal(size=(2, 7)))]
        with self.assertRaises(ValueError):
            merge.merge_tensors(other, 1)
        missing = one + [{"name": "b", "scale": 1.0, "tensors": {"model.layers.0.self_attn.q_proj.lora_a": rng.normal(size=(6, 2))}}]
        with self.assertRaises(ValueError):
            merge.merge_tensors(missing, 1)

    def test_rank_bounds(self):
        self.assertEqual(merge.merge_rank(8, 3, 16), 3)
        self.assertEqual(merge.merge_rank(8, 99, 16), 8)
        self.assertEqual(merge.merge_rank(8, 3, 2), 2)
        for bad in (0, -1, 1.5, True):
            with self.assertRaises(ValueError):
                merge.merge_rank(8, bad, 16)


class RetentionTest(unittest.TestCase):
    def test_keeps_the_share_of_the_individual_gain(self):
        self.assertAlmostEqual(merge.retention(2.0, 1.0, 1.5), 0.5)
        self.assertAlmostEqual(merge.retention(2.0, 1.0, 1.0), 1.0)
        self.assertAlmostEqual(merge.retention(2.0, 1.0, 2.5), -0.5)

    def test_no_individual_gain_is_null(self):
        self.assertIsNone(merge.retention(2.0, 2.0, 1.0))
        self.assertIsNone(merge.retention(2.0, 2.005, 1.0))

    def test_scale_is_baked_into_the_merged_factors(self):
        rng = np.random.default_rng(3)
        adapters = [
            adapter("a", rng.normal(size=(6, 2)), rng.normal(size=(2, 5)), 4.0),
            adapter("b", rng.normal(size=(6, 2)), rng.normal(size=(2, 5)), 1.0),
        ]
        merged, _ = merge.merge_tensors(adapters, 4)
        expected = update(adapters[0]["tensors"], 4.0) + update(adapters[1]["tensors"], 1.0)
        np.testing.assert_allclose(update(merged), expected, atol=2e-5)


if __name__ == "__main__":
    unittest.main()
