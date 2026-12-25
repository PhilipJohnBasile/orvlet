# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.

import hashlib
import socket
import struct
import subprocess
import unittest

import numpy as np

from scripts.quantization import curvetq_moe_quantize as codec


class CurveTQMoEQuantizeTests(unittest.TestCase):
    def test_expert_ldl_handles_correlation_and_recovers_hessian(self):
        _, hessian = codec.synthetic_expert(seed=42, rows=2, columns=65)
        upper, diagonal = codec.reverse_ldl(hessian)
        np.testing.assert_allclose(upper @ np.diag(diagonal) @ upper.T, hessian, atol=1e-12)
        np.testing.assert_array_equal(np.diag(upper), np.ones(65))
        self.assertTrue((diagonal > 0).all())
        self.assertFalse(np.allclose(diagonal, hessian.diagonal()))

    def test_search_uses_curvature_and_stores_the_start_state(self):
        rng = np.random.default_rng(17)
        target = rng.normal(0, 0.3, 64)
        curvature = np.geomspace(0.01, 10, 64)
        table = codec.gaussian_table()
        trellis = codec.Trellis(table)
        start, codes, weighted = trellis.encode(target, curvature)
        _, _, unweighted = trellis.encode(target, np.ones(64))
        self.assertLess(np.sum(curvature * (target - weighted) ** 2),
                        np.sum(curvature * (target - unweighted) ** 2) * 0.95)
        replay = []
        state = start
        for code in codes:
            window = (state << 2) | int(code)
            # Independent scalar transcription of the v1 emission and transition.
            index = (((window ^ (window >> 7)) * 0x9E3779B1) & 0xFFFFFFFF) >> 25
            replay.append(np.float32(table[index]) / np.float32(127))
            state = window & 0x3FFF
        self.assertIn(start, range(1 << 14))
        np.testing.assert_array_equal(replay, weighted)

    def test_binary_golden_shared_with_swift(self):
        columns = np.arange(67)
        weights = np.vstack((((columns * 37 % 71) - 35) / 64, ((columns * 53 % 79) - 39) / 32))
        mode = (columns % 5 - 2) / 16
        hessian = np.diag(1 + (columns % 7) / 8) + np.outer(mode, mode)
        packed, dense = codec.quantize(weights, hessian)
        self.assertEqual(struct.unpack_from("<8sII", packed), (b"ORVCTQ01", 2, 67))
        self.assertEqual(dense.shape, (2, 67))
        self.assertEqual(hashlib.sha256(packed).hexdigest(),
                         "a1cbbeecc5d51ba07232db70f459e66c5242aa0c50d6e1ad8149778775b07ef1")
        self.assertEqual(hashlib.sha256(dense.astype("<f4").tobytes()).hexdigest(),
                         "d0f4872b33c392332ddb24978696c8db3a259e3acaf93bb835d2ba37a6503b46")

    def test_synthetic_experts_beat_both_baselines(self):
        for seed in (42, 1704):
            with self.subTest(seed=seed):
                weights, hessian = codec.synthetic_expert(seed=seed, rows=8, columns=256)
                packed, metrics = codec.compare(weights, hessian)
                for baseline in ("affine_2bit", "q2_0"):
                    for metric in ("hessian_distortion", "frobenius_mse", "cosine_error"):
                        self.assertLess(metrics["curvetq"][metric], metrics[baseline][metric] * 0.8)
                self.assertEqual(metrics["curvetq"]["bits_per_weight"], 8 * len(packed) / weights.size)
                self.assertEqual(metrics["q2_0"]["bits_per_weight"], 2.25)
                self.assertEqual(metrics["affine_2bit"]["bits_per_weight"], 2.5)

    def test_zero_groups_and_invalid_dimensions(self):
        weights = np.zeros((1, 65))
        packed, decoded = codec.quantize(weights, np.eye(65))
        self.assertEqual(packed[-36:], bytes(36))
        np.testing.assert_array_equal(decoded, weights)
        with self.assertRaises(ValueError):
            codec.quantize(weights, np.eye(64))

    def test_audit_hook_blocks_socket_and_subprocess_operations(self):
        with self.assertRaisesRegex(PermissionError, "CurveTQ is offline"):
            socket.socket()
        with self.assertRaisesRegex(PermissionError, "CurveTQ is offline"):
            subprocess.run(["/usr/bin/true"], check=True)


if __name__ == "__main__":
    unittest.main()
