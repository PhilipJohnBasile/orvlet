# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Row 2000: CKA layer clustering and depth-compression planning (pure functions).

The real compression run is a GPU command in the receipt; these tests pin the math and the budget
rules without MLX, so a regression in clustering or the removal cap fails fast on any machine.
"""

import json
import math
import sys
import unittest
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "packages/desktop/native/train-worker"
sys.path.insert(0, str(WORKER))

import orvlet_depth_compression_row2000 as depth


class CkaTests(unittest.TestCase):
    def test_identical_representations_have_unit_cka(self):
        rows = [[math.sin(i * 0.3 + j) for j in range(6)] for i in range(32)]
        self.assertAlmostEqual(depth.linear_cka(rows, rows), 1.0, places=9)

    def test_independent_representations_are_near_zero(self):
        left = [[float(i % 7), float((i * 3) % 5), float(i % 2)] for i in range(64)]
        right = [[float((i * 11) % 13), float((i * 5) % 3), float((i * 7) % 4)] for i in range(64)]
        self.assertLess(depth.linear_cka(left, right), 0.35)

    def test_matrix_is_symmetric(self):
        rows = [[math.cos(i + j) for j in range(4)] for i in range(16)]
        matrix = depth.cka_matrix([rows, rows, rows])
        for i in range(3):
            for j in range(3):
                self.assertEqual(matrix[i][j], matrix[j][i])

    def test_shape_mismatch_is_rejected(self):
        with self.assertRaises(depth.DepthCompressionError):
            depth.linear_cka([[1.0, 2.0]], [[1.0, 2.0], [3.0, 4.0]])


class ClusterTests(unittest.TestCase):
    @staticmethod
    def matrix(adjacent):
        count = len(adjacent) + 1
        matrix = [[0.0] * count for _ in range(count)]
        for index, value in enumerate(adjacent):
            matrix[index][index + 1] = value
            matrix[index + 1][index] = value
        for index in range(count):
            matrix[index][index] = 1.0
        return matrix

    def test_adjacent_clusters_stop_at_the_threshold(self):
        clusters = depth.adjacent_clusters(self.matrix([0.9, 0.2, 0.95, 0.96, 0.1]), 0.85)
        self.assertEqual(clusters, [[0, 1], [2, 3, 4]])

    def test_plan_keeps_a_medoid_and_respects_the_budget(self):
        # Layers 2-3 and 5-6 are the only similar pairs; the removal budget is 50%.
        adjacent = [0.2, 0.2, 0.95, 0.2, 0.2, 0.95, 0.2]
        plan = depth.plan_depth(self.matrix(adjacent), 0.85, 2, 0.5, 2)
        self.assertEqual(plan["clusters"], [[2, 3], [5, 6]])
        self.assertEqual(plan["removed"], [3, 6])
        self.assertEqual([entry["representative"] for entry in plan["keep"]], [0, 1, 2, 4, 5, 7])

    def test_plan_truncates_a_large_cluster_to_the_removal_cap(self):
        plan = depth.plan_depth(self.matrix([1.0] * 7), 0.85, 2, 0.25, 2)
        self.assertEqual(len(plan["keep"]), 6)
        self.assertEqual(len(plan["removed"]), 2)
        # The medoid of [0, 1, 2] is layer 1 (it is adjacent to both); 0 and 2 are removed.
        self.assertEqual(plan["removed"], [0, 2])

    def test_plan_refuses_a_model_with_no_similar_pair(self):
        with self.assertRaises(depth.DepthCompressionError) as context:
            depth.plan_depth(self.matrix([0.1] * 5), 0.85, 2, 0.5, 2)
        self.assertEqual(context.exception.args[0], "no-similar-layers")

    def test_plan_refuses_a_model_too_shallow_to_remove(self):
        # Two layers cannot lose one and still keep the declared minimum of two.
        with self.assertRaises(depth.DepthCompressionError):
            depth.plan_depth(self.matrix([0.95]), 0.85, 2, 0.5, 2)


class JobTests(unittest.TestCase):
    def job(self, **overrides):
        value = {"input": "/tmp/input", "output": "/tmp/output", "corpus": [__file__],
                 "cka": {"threshold": 0.9, "minGroup": 2, "maxRemoveFraction": 0.5}}
        value.update(overrides)
        return value

    def test_relative_paths_are_rejected(self):
        with self.assertRaises(depth.DepthCompressionError):
            depth.validate_job(self.job(input="relative/model"))

    def test_output_inside_input_is_rejected(self):
        with self.assertRaises(depth.DepthCompressionError):
            depth.validate_job(self.job(input="/tmp/model", output="/tmp/model/compressed"))

    def test_missing_corpus_is_rejected(self):
        with self.assertRaises(depth.DepthCompressionError):
            depth.validate_job(self.job(corpus=["/tmp/does-not-exist.md"]))

    def test_bad_threshold_and_recovery_mode_are_rejected(self):
        with self.assertRaises(depth.DepthCompressionError):
            depth.validate_job(self.job(cka={"threshold": 0}))
        with self.assertRaises(depth.DepthCompressionError):
            depth.validate_job(self.job(recovery={"mode": "full"}))

    def test_job_round_trips(self):
        job = self.job(recovery={"mode": "lora", "steps": 10, "rank": 4, "learningRate": 0.001})
        self.assertEqual(depth.validate_job(job), job)


if __name__ == "__main__":
    unittest.main()
