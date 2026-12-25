# SPDX-License-Identifier: Apache-2.0
"""Row 2802: the straight-through fake quantizer and its wiring (python3 -m unittest tests.test_qat_row2802 from train-worker)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import mlx.core as mx
import mlx.nn as nn
from mlx.utils import tree_flatten
from mlx_lm.tuner.lora import LoRALinear

import orvlet_qat as qat


def rand(shape, seed=0, dtype=mx.float32):
    mx.random.seed(seed)
    return mx.random.normal(shape).astype(dtype)


class FakeQuantizeTests(unittest.TestCase):
    def test_forward_is_the_quantize_dequantize_round_trip(self):
        w = rand((16, 128))
        q, s, b = mx.quantize(w, group_size=64, bits=4)
        expected = mx.dequantize(q, s, b, group_size=64, bits=4)
        self.assertTrue(mx.array_equal(qat.fake_quantize(w, 4, 64), expected))
        self.assertGreater(float(mx.abs(expected - w).max().item()), 0.0)  # it really rounds

    def test_gradient_passes_through_as_identity(self):
        w = rand((8, 64), 1)
        c = rand((8, 64), 2)
        grad = mx.grad(lambda x: (qat.fake_quantize(x, 3, 32) * c).sum())(w)
        self.assertTrue(mx.allclose(grad, c))

    def test_higher_bits_round_closer(self):
        w = rand((32, 128), 3)
        errors = [float(mx.abs(qat.fake_quantize(w, bits, 64) - w).mean().item()) for bits in (2, 4, 8)]
        self.assertGreater(errors[0], errors[1])
        self.assertGreater(errors[1], errors[2])

    def test_dtype_is_kept(self):
        w = rand((8, 64), 4, mx.bfloat16)
        self.assertEqual(qat.fake_quantize(w, 4, 32).dtype, mx.bfloat16)


class ModuleTests(unittest.TestCase):
    def lora(self, dims=64, out=32):
        lin = nn.Linear(dims, out, bias=False)
        lin.weight = rand((out, dims), 5)
        module = LoRALinear.from_base(lin, r=4, scale=2.0)
        module.lora_b = rand((4, out), 6) * 0.1
        return module

    def test_lora_forward_matches_fuse_then_quantize(self):
        module = self.lora()
        x = rand((3, 64), 7)
        fused = module.fuse()
        q, s, b = mx.quantize(fused.weight, group_size=32, bits=4)
        expected = x @ mx.dequantize(q, s, b, group_size=32, bits=4).T
        qat.apply_qat(nn.Sequential(module), [module], 4, 32)
        self.assertTrue(mx.allclose(module(x), expected, atol=1e-5))

    def test_parameter_names_and_fuse_are_unchanged(self):
        module = self.lora()
        before = sorted(name for name, _ in tree_flatten(module.parameters()))
        qat.apply_qat(nn.Sequential(module), [module], 4, 32)
        self.assertEqual(sorted(name for name, _ in tree_flatten(module.parameters())), before)
        self.assertIsInstance(module, LoRALinear)
        self.assertIsInstance(module.fuse(), nn.Linear)

    def test_lora_adapters_get_gradients_through_the_quantizer(self):
        module = self.lora()
        module.freeze()
        module.unfreeze(keys=["lora_a", "lora_b"])
        qat.apply_qat(nn.Sequential(module), [module], 4, 32)
        x = rand((3, 64), 8)
        loss_and_grad = nn.value_and_grad(module, lambda m: (m(x) ** 2).sum())
        _, grads = loss_and_grad(module)
        flat = dict(tree_flatten(grads))
        self.assertGreater(float(mx.abs(flat["lora_a"]).max().item()), 0.0)
        self.assertGreater(float(mx.abs(flat["lora_b"]).max().item()), 0.0)

    def test_full_linear_trains_its_own_weight_with_bias(self):
        lin = nn.Linear(64, 16, bias=True)
        lin.weight, lin.bias = rand((16, 64), 9), rand((16,), 10)
        x = rand((2, 64), 11)
        qat.apply_qat(nn.Sequential(lin), [lin], 4, 64)
        q, s, b = mx.quantize(rand((16, 64), 9), group_size=64, bits=4)
        self.assertTrue(mx.allclose(lin(x), x @ mx.dequantize(q, s, b, group_size=64, bits=4).T + rand((16,), 10), atol=1e-5))
        _, grads = nn.value_and_grad(lin, lambda m: (m(x) ** 2).sum())(lin)
        self.assertGreater(float(mx.abs(grads["weight"]).max().item()), 0.0)

    def test_layers_that_do_not_divide_the_group_are_skipped_and_reported(self):
        ok, odd = nn.Linear(64, 8, bias=False), nn.Linear(48, 8, bias=False)
        block = nn.Sequential(ok, odd)
        summary = qat.apply_qat(block, [block], 4, 64)
        self.assertEqual((summary["wrappedLayers"], summary["skippedLayers"]), (1, 1))
        with self.assertRaises(ValueError):
            qat.apply_qat(nn.Sequential(nn.Linear(48, 8)), [nn.Sequential(nn.Linear(48, 8))], 4, 64)

    def test_wrapping_twice_does_not_stack(self):
        lin = nn.Linear(64, 8, bias=False)
        block = nn.Sequential(lin)
        qat.apply_qat(block, [block], 4, 64)
        with self.assertRaises(ValueError):  # already wrapped: nothing left to wrap
            qat.apply_qat(block, [block], 4, 64)
        self.assertEqual(lin.qat_bits, 4)


class ValidationTests(unittest.TestCase):
    base = {"method": "sft", "fineTuneType": "lora", "dropout": 0.0, "qat": {"bits": 4, "groupSize": 64}}

    def test_accepts_the_supported_grid(self):
        for bits in (2, 3, 4, 5, 6, 8):
            for group in (32, 64, 128):
                self.assertEqual(qat.validate_qat({**self.base, "qat": {"bits": bits, "groupSize": group}}), (bits, group))

    def test_refusals(self):
        for override in ({"qat": {"bits": 7, "groupSize": 64}}, {"qat": {"bits": 4, "groupSize": 16}}, {"method": "dpo"},
                         {"fineTuneType": "dora"}, {"dropout": 0.1}, {"dtLora": {"stableRank": 2}}, {"qat": {"bits": True}}):
            with self.assertRaises(ValueError, msg=str(override)):
                qat.validate_qat({**self.base, **override})

    def test_full_fine_tuning_allows_dropout_setting(self):
        self.assertEqual(qat.validate_qat({**self.base, "fineTuneType": "full", "dropout": 0.1}), (4, 64))


if __name__ == "__main__":
    unittest.main()
