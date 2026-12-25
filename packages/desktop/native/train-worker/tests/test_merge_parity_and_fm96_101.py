# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""CPU-only coverage for merge parity guards using standard-library fixtures and backend mocks."""

from contextlib import contextmanager
from importlib import import_module
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, call, patch


WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))
import orvlet_merge_parity_guards as parity  # noqa: E402


class FakeBackend(ModuleType):
    def __init__(self):
        super().__init__("mlx.core")
        self.cpu = "cpu"
        self.float32 = "float32"
        self.device = "previous-device"
        self.cache_limit = 256
        self.default_device = lambda: self.device
        self.set_default_device = Mock(side_effect=self._set_default_device)
        self.set_cache_limit = Mock(side_effect=self._set_cache_limit)
        self.quantize = Mock(return_value=("packed", "scales", "biases"))
        self.eval = Mock()

    def _set_default_device(self, device):
        self.device = device

    def _set_cache_limit(self, cache_limit):
        previous, self.cache_limit = self.cache_limit, cache_limit
        return previous


@contextmanager
def fake_merge_workers(mx):
    numpy = ModuleType("numpy")
    numpy.float32, numpy.float16, numpy.float64, numpy.int64 = "float32", "float16", "float64", "int64"
    numpy.prod = lambda shape, dtype: math.prod(shape)
    numpy.ascontiguousarray = numpy.array = lambda value: value
    mlx = ModuleType("mlx")
    mlx.core = mx
    with patch.dict(sys.modules, {
        "numpy": numpy, "mlx": mlx, "mlx.core": mx, "orvlet_merge_methods": ModuleType("orvlet_merge_methods"),
    }):
        for module in ("orvlet_merge", "orvlet_quant_merge"):
            sys.modules.pop(module, None)
        yield import_module("orvlet_quant_merge")


def make_checkpoint(folder, *, bits=4, changed_shared=False, override=None, attention=False):
    folder.mkdir()
    quantization = {"bits": bits, "group_size": 64}
    if override is not None:
        quantization["model.layers.0.mlp.shared_expert.gate_proj"] = override
    (folder / "config.json").write_text(json.dumps({"quantization": quantization}), encoding="utf-8")
    tensors = {}
    weights = {"mlp.shared_expert.gate_proj": 2 if changed_shared else 1, "mlp.switch_mlp.gate_proj": 3}
    if attention:
        weights["self_attn.q_proj"] = 4
    for module, weight in weights.items():
        prefix = "model.layers.0." + module
        tensors[prefix + ".weight"] = ("U32", [1, bits * 2], struct.pack("<I", weight) * (bits * 2))
        tensors[prefix + ".scales"] = ("BF16", [1, 1], b"\x80\x3f")
        tensors[prefix + ".biases"] = ("BF16", [1, 1], b"\x00\x80")
    header, payload = {"__metadata__": {"format": "pt"}}, bytearray()
    for name, (dtype, shape, raw) in sorted(tensors.items()):
        header[name] = {"dtype": dtype, "shape": shape, "data_offsets": [len(payload), len(payload) + len(raw)]}
        payload.extend(raw)
    encoded = json.dumps(header, separators=(",", ":")).encode()
    encoded += b" " * (-len(encoded) % 8)
    (folder / "model.safetensors").write_bytes(struct.pack("<Q", len(encoded)) + encoded + payload)


class MergeParityGuardTests(unittest.TestCase):
    def test_cpu_and_cache_scope_is_nested_and_restored_after_an_exception(self):
        mx = FakeBackend()
        with self.assertRaisesRegex(RuntimeError, "inside merge"), parity.cpu_merge_device_guard(mx):
            self.assertEqual((mx.device, mx.cache_limit), ("cpu", 0))
            with parity.cpu_merge_device_guard(mx):
                self.assertEqual((mx.device, mx.cache_limit), ("cpu", 0))
            self.assertEqual((mx.device, mx.cache_limit), ("cpu", 0))
            raise RuntimeError("inside merge")
        self.assertEqual((mx.device, mx.cache_limit), ("previous-device", 256))
        self.assertEqual(mx.set_default_device.call_args_list, [call("cpu"), call("cpu"), call("cpu"), call("previous-device")])
        self.assertEqual(mx.set_cache_limit.call_args_list, [call(0), call(0), call(0), call(256)])

    def test_device_is_restored_when_cache_setup_fails(self):
        mx = FakeBackend()
        mx.set_cache_limit.side_effect = RuntimeError("cache setup")
        with self.assertRaisesRegex(RuntimeError, "cache setup"), parity.cpu_merge_device_guard(mx):
            self.fail("the merge body ran without a cache guard")
        self.assertEqual(mx.device, "previous-device")

    def test_atomic_shard_write_publishes_only_after_success(self):
        with tempfile.TemporaryDirectory() as root:
            destination = Path(root) / "model.safetensors"
            destination.write_bytes(b"old")
            with self.assertRaisesRegex(OSError, "write failed"), parity.atomic_shard_path(destination) as shard:
                self.assertEqual(shard.parent, destination.parent)
                self.assertEqual(shard.suffix, destination.suffix)
                shard.write_bytes(b"partial")
                self.assertEqual(destination.read_bytes(), b"old")
                raise OSError("write failed")
            self.assertEqual(destination.read_bytes(), b"old")
            self.assertEqual(list(Path(root).iterdir()), [destination])
            with parity.atomic_shard_path(destination) as shard:
                shard.write_bytes(b"complete")
                self.assertEqual(destination.read_bytes(), b"old")
            self.assertEqual(destination.read_bytes(), b"complete")
            self.assertEqual(list(Path(root).iterdir()), [destination])

    def test_masked_gdn_never_enters_unmasked_dispatch(self):
        self.assertIsNone(parity.assert_nax_gdn_unmasked(None))
        for mask in ([], False, [True], [True, False]):
            with self.subTest(mask=mask), self.assertRaisesRegex(ValueError, "checkpointed recurrence"):
                parity.assert_nax_gdn_unmasked(mask)

    def test_q4_and_q8_quantization_require_fp32_and_materialize_each_output(self):
        for bits in (4, 8):
            with self.subTest(bits=bits):
                mx = FakeBackend()
                for dtype in ("bfloat16", "float16", "float64"):
                    with self.assertRaisesRegex(ValueError, "requires FP32"):
                        parity.quantize_from_fp32_only(mx, SimpleNamespace(dtype=dtype), group_size=64, bits=bits)
                mx.quantize.assert_not_called()
                mx.eval.assert_not_called()
                weights = SimpleNamespace(dtype=mx.float32)
                self.assertEqual(parity.quantize_from_fp32_only(mx, weights, group_size=64, bits=bits), mx.quantize.return_value)
                mx.quantize.assert_called_once_with(weights, group_size=64, bits=bits)
                self.assertEqual(mx.eval.call_args_list, [call("packed"), call("scales"), call("biases")])

    def test_each_adapted_layer_must_clear_a_finite_rms_floor(self):
        parity.validate_lora_delta_rms_floor({"layer.0": 6.5e-5, "layer.1": 1e-4})
        for invalid in (0, 1.5e-5, float("nan"), float("inf"), True, "0.01"):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, "layer.1"):
                parity.validate_lora_delta_rms_floor({"layer.0": 0.01, "layer.1": invalid})
        for absent in ({}, None, [0.001]):
            with self.subTest(absent=absent), self.assertRaisesRegex(ValueError, "evidence is required"):
                parity.validate_lora_delta_rms_floor(absent)
        with self.assertRaisesRegex(ValueError, "floor must be finite and positive"):
            parity.validate_lora_delta_rms_floor({"layer.0": 1e-4}, min_rms=0)

    def test_target_mode_rejects_all_non_attention_gdn_adapter_keys(self):
        parity.validate_moe_merge_target_mode("attn_gdn_only", ["layers.0.self_attn.q_proj.weight", "layers.1.linear_attn.in_proj_qkv.weight"])
        for key in ("layers.2.mlp.shared_expert.up_proj.weight", "layers.2.mlp.shared_experts.0.up_proj.weight"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "frozen in Q4"):
                parity.validate_moe_merge_target_mode("attn_gdn_only", [key])
        with self.assertRaisesRegex(ValueError, "outside"):
            parity.validate_moe_merge_target_mode("attn_gdn_only", ["layers.2.mlp.switch_mlp.gate_proj.weight"])
        with self.assertRaisesRegex(ValueError, "Unsupported"):
            parity.validate_moe_merge_target_mode("q8_shared_expert", [])

    def test_worker_keeps_fp32_when_dispatching_quantization(self):
        mx = FakeBackend()
        mx.array = Mock(side_effect=lambda value: value)
        with fake_merge_workers(mx) as worker:
            for bits in (4, 8):
                weights = SimpleNamespace(dtype=mx.float32)
                worker._quantize_rows(mx, weights, 64, bits)
                mx.array.assert_called_with(weights)
                mx.quantize.assert_called_with(weights, group_size=64, bits=bits)
            with self.assertRaisesRegex(worker.QuantMergeRefused, "FP32"):
                worker._quantize_rows(mx, SimpleNamespace(dtype="bfloat16"), 64, 8)

    def test_worker_preserves_frozen_shard_bytes_and_restores_device(self):
        mx = FakeBackend()
        with tempfile.TemporaryDirectory() as root, fake_merge_workers(mx) as worker:
            a, b, out = (Path(root) / name for name in ("a", "b", "out"))
            make_checkpoint(a)
            make_checkpoint(b)
            report = worker.merge([a, b], out, target_mode="attn_gdn_only", layer_rms_map={"layer.0": 1e-4})
            self.assertEqual(report["frozenTensorCount"], 6)
            self.assertEqual((out / "model.safetensors").read_bytes(), (a / "model.safetensors").read_bytes())
            self.assertEqual((mx.device, mx.cache_limit), ("previous-device", 256))
            self.assertEqual(mx.set_default_device.call_args_list, [call("cpu"), call("previous-device")])
            mx.quantize.assert_not_called()

    def test_worker_evaluates_dequantize_and_f32_requantize_inside_cpu_scope(self):
        mx = FakeBackend()
        chunk = MagicMock(dtype=mx.float32, size=64, shape=(1, 8))
        packed = Mock()
        chunk.__getitem__.return_value = chunk
        chunk.astype.return_value = chunk
        mx.array = lambda value: value
        mx.dequantize = Mock(return_value=chunk)

        def quantize(weights, *, group_size, bits):
            self.assertEqual((mx.device, mx.cache_limit), ("cpu", 0))
            self.assertEqual((weights.dtype, group_size, bits), ("float32", 64, 4))
            return packed, "scales", "biases"

        mx.quantize.side_effect = quantize
        with tempfile.TemporaryDirectory() as root, fake_merge_workers(mx) as worker:
            a, b, out = (Path(root) / name for name in ("a", "b", "out"))
            make_checkpoint(a, attention=True)
            make_checkpoint(b, attention=True)
            worker.np.concatenate = lambda chunks, axis: chunks[0]
            worker.methods.merge_tensor = Mock(return_value=chunk)
            with (patch.object(worker.QuantizedCheckpoint, "read", return_value=chunk),
                  patch.object(worker, "_encode", side_effect=lambda data, dtype: bytes(32 if dtype == "U32" else 2)),
                  patch.object(worker, "_relative", return_value=0)):
                report = worker.merge([a, b], out, target_mode="attn_gdn_only")
            self.assertEqual(report["chunksMerged"], 1)
            self.assertEqual(report["frozenTensorCount"], 6)
            mx.quantize.assert_called_once_with(chunk, group_size=64, bits=4)
            self.assertEqual(mx.eval.call_args_list, [call(chunk), call(chunk), call(packed), call("scales"), call("biases")])
            self.assertEqual((mx.device, mx.cache_limit), ("previous-device", 256))

    def test_worker_refuses_changed_shared_experts_q8_and_gated_rms(self):
        mx = FakeBackend()
        cases = (
            ({}, {"changed_shared": True}, {}, "nonzero shared-expert"),
            ({"bits": 8}, {"bits": 8}, {}, "common Q4"),
            ({"override": {"bits": 8}}, {"override": {"bits": 8}}, {}, "uniform Q4"),
            ({}, {}, {"layer_rms_map": {"layer.0": 1.5e-5}}, "LoRA delta RMS"),
        )
        for first, second, options, reason in cases:
            with (self.subTest(reason=reason), tempfile.TemporaryDirectory() as root,
                  fake_merge_workers(mx) as worker):
                a, b, out = (Path(root) / name for name in ("a", "b", "out"))
                make_checkpoint(a, **first)
                make_checkpoint(b, **second)
                with self.assertRaisesRegex(worker.QuantMergeRefused, reason):
                    worker.merge([a, b], out, target_mode="attn_gdn_only", **options)
                self.assertEqual(set(Path(root).iterdir()), {a, b})
                self.assertEqual((mx.device, mx.cache_limit), ("previous-device", 256))


if __name__ == "__main__":
    unittest.main()
