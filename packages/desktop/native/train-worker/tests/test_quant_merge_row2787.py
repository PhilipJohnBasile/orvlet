# SPDX-License-Identifier: Apache-2.0
"""Row 2787: group-by-group merge of MLX-quantized checkpoints, refusals and chunk independence."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from safetensors.numpy import load_file, save_file

WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))
import orvlet_quant_merge as qm  # noqa: E402


def mlx_available():
    try:
        import mlx.core  # noqa: F401

        return True
    except Exception:
        return False


CONFIG = {"model_type": "tiny", "architectures": ["TinyForCausalLM"], "hidden_size": 8, "vocab_size": 3,
          "quantization": {"group_size": 64, "bits": 4}}
ROWS, COLS, GROUP, BITS = 4, 128, 64, 4


def quantize_values(values, dtype=np.float16):
    import mlx.core as mx

    packed, scales, biases = mx.quantize(mx.array(values, dtype=mx.float32), group_size=GROUP, bits=BITS)
    mx.eval(packed, scales, biases)
    return np.array(packed, dtype=np.uint32), np.array(scales).astype(dtype), np.array(biases).astype(dtype)


def dequantize_values(packed, scales, biases):
    import mlx.core as mx

    value = mx.dequantize(mx.array(packed), mx.array(scales), mx.array(biases), group_size=GROUP, bits=BITS)
    mx.eval(value)
    return np.array(value.astype(mx.float32))


def make(folder, seed, config=None, norm_scale=1.0, pack_override=None):
    folder = Path(folder)
    folder.mkdir(parents=True)
    (folder / "config.json").write_text(json.dumps(config or CONFIG))
    (folder / "tokenizer.json").write_text("tok")
    rng = np.random.default_rng(seed)
    weight = rng.standard_normal((ROWS, COLS)).astype(np.float32)
    packed, scales, biases = quantize_values(weight)
    tensors = {
        "model.layers.0.proj.weight": pack_override if pack_override is not None else packed,
        "model.layers.0.proj.scales": scales,
        "model.layers.0.proj.biases": biases,
        "model.layers.0.norm.weight": (np.arange(COLS, dtype=np.float32) * norm_scale),
    }
    save_file(tensors, str(folder / "model.safetensors"))
    return str(folder), weight


@unittest.skipUnless(mlx_available(), "needs MLX for quantize/dequantize")
class QuantizedMergeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)

    def tearDown(self):
        self.temporary.cleanup()

    def test_linear_merge_of_packed_groups_dequantizes_to_the_weighted_average(self):
        a, weight_a = make(self.root / "a", 1)
        b, weight_b = make(self.root / "b", 2)
        out = self.root / "merged"
        report = qm.merge([a, b], str(out), "linear")
        saved = load_file(str(out / "model.safetensors"))
        self.assertEqual(saved["model.layers.0.proj.weight"].dtype, np.uint32)
        merged = dequantize_values(saved["model.layers.0.proj.weight"], saved["model.layers.0.proj.scales"], saved["model.layers.0.proj.biases"])
        # Compare with the dequantized parents (what the merge actually reads); the residual is requantization noise.
        a_saved, b_saved = load_file(str(Path(a) / "model.safetensors")), load_file(str(Path(b) / "model.safetensors"))
        expected = (dequantize_values(a_saved["model.layers.0.proj.weight"], a_saved["model.layers.0.proj.scales"], a_saved["model.layers.0.proj.biases"])
                    + dequantize_values(b_saved["model.layers.0.proj.weight"], b_saved["model.layers.0.proj.scales"], b_saved["model.layers.0.proj.biases"])) / 2
        np.testing.assert_allclose(merged, expected, atol=0.3)
        np.testing.assert_allclose(merged, (weight_a + weight_b) / 2, atol=0.55)
        # The norm tensor is merged as a plain float tensor and stays the parents' dtype.
        np.testing.assert_allclose(saved["model.layers.0.norm.weight"], np.arange(COLS, dtype=np.float32))
        self.assertEqual(report["quantization"], {"group_size": 64, "bits": 4})
        self.assertGreaterEqual(report["quantizedGroupsMerged"], 2)
        self.assertTrue((out / "merge_report.json").is_file())
        self.assertFalse((out / "model.safetensors.index.json").exists())

    def test_weights_are_normalised_and_slerp_uses_its_own_interpolation(self):
        a, weight_a = make(self.root / "a", 3)
        b, weight_b = make(self.root / "b", 4)
        qm.merge([a, b], str(self.root / "weighted"), "linear", weights=[1, 3])
        saved = load_file(str(self.root / "weighted" / "model.safetensors"))
        merged = dequantize_values(saved["model.layers.0.proj.weight"], saved["model.layers.0.proj.scales"], saved["model.layers.0.proj.biases"])
        a_saved, b_saved = load_file(str(Path(a) / "model.safetensors")), load_file(str(Path(b) / "model.safetensors"))
        expected = (dequantize_values(a_saved["model.layers.0.proj.weight"], a_saved["model.layers.0.proj.scales"], a_saved["model.layers.0.proj.biases"])
                    + 3 * dequantize_values(b_saved["model.layers.0.proj.weight"], b_saved["model.layers.0.proj.scales"], b_saved["model.layers.0.proj.biases"])) / 4
        np.testing.assert_allclose(merged, expected, atol=0.3)
        np.testing.assert_allclose(merged, (weight_a + 3 * weight_b) / 4, atol=0.6)
        qm.merge([a, b], str(self.root / "slerp"), "slerp", params={"t": 0.25})
        slerped = load_file(str(self.root / "slerp" / "model.safetensors"))
        self.assertEqual(slerped["model.layers.0.proj.weight"].shape, (ROWS, COLS * BITS // 32))
        with self.assertRaises(qm.QuantMergeRefused):
            qm.merge([a, b], str(self.root / "bad"), "slerp", weights=[1, 1])

    def test_chunk_rows_do_not_change_a_single_byte_of_the_output(self):
        a, _ = make(self.root / "a", 5)
        b, _ = make(self.root / "b", 6)
        qm.merge([a, b], str(self.root / "small-chunks"), "linear", chunk_rows=1)
        qm.merge([a, b], str(self.root / "big-chunks"), "linear", chunk_rows=1024)
        self.assertEqual((self.root / "small-chunks" / "model.safetensors").read_bytes(),
                         (self.root / "big-chunks" / "model.safetensors").read_bytes())

    def test_task_arithmetic_uses_the_quantized_base(self):
        base, _ = make(self.root / "base", 7)
        a, _ = make(self.root / "a", 8)
        b, _ = make(self.root / "b", 9)
        qm.merge([a, b], str(self.root / "task"), "task_arithmetic", base_dir=base, params={"scale": 0.5})
        saved = load_file(str(self.root / "task" / "model.safetensors"))
        self.assertEqual(saved["model.layers.0.proj.weight"].dtype, np.uint32)
        with self.assertRaises(qm.QuantMergeRefused):
            qm.merge([a, b], str(self.root / "no-base"), "task_arithmetic")

    def test_mismatched_widths_and_mixed_precision_are_refused(self):
        a, _ = make(self.root / "a", 10)
        other_config = dict(CONFIG, quantization={"group_size": 32, "bits": 8})
        b, _ = make(self.root / "b", 11, config=other_config)
        with self.assertRaises(qm.QuantMergeRefused) as mismatch:
            qm.merge([a, b], str(self.root / "mismatch"))
        self.assertIn("Quantization mismatch", str(mismatch.exception))
        self.assertFalse((self.root / "mismatch").exists(), "a refusal never leaves a partial output")

        plain = self.root / "plain"
        plain.mkdir()
        (plain / "config.json").write_text(json.dumps({"model_type": "tiny", "architectures": ["TinyForCausalLM"]}))
        (plain / "tokenizer.json").write_text("tok")
        save_file({"model.layers.0.proj.weight": np.zeros((ROWS, COLS), dtype=np.float32)}, str(plain / "model.safetensors"))
        with self.assertRaises(qm.QuantMergeRefused):
            qm.merge([a, str(plain)], str(self.root / "mixed"))

    def test_a_missing_scale_tensor_is_refused_by_name_validation(self):
        a, _ = make(self.root / "a", 12)
        b = self.root / "b"
        b.mkdir()
        (b / "config.json").write_text(json.dumps(CONFIG))
        (b / "tokenizer.json").write_text("tok")
        saved = load_file(str(Path(a) / "model.safetensors"))
        saved.pop("model.layers.0.proj.scales")
        save_file(saved, str(b / "model.safetensors"))
        with self.assertRaises(qm.QuantMergeRefused):
            qm.merge([a, str(b)], str(self.root / "missing-scales"))


def make_mlx_bf16(folder, seed):
    """A real MLX-saved quantized tensor with BF16 scales, the layout the 4-bit hubs ship."""
    import mlx.core as mx

    folder = Path(folder)
    folder.mkdir(parents=True)
    (folder / "config.json").write_text(json.dumps(CONFIG))
    (folder / "tokenizer.json").write_text("tok")
    rng = np.random.default_rng(seed)
    weight = mx.array(rng.standard_normal((ROWS, COLS)).astype(np.float32), dtype=mx.bfloat16)
    packed, scales, biases = mx.quantize(weight, group_size=GROUP, bits=BITS)
    mx.eval(packed, scales, biases)
    mx.save_safetensors(str(folder / "model.safetensors"), {
        "model.layers.0.proj.weight": packed,
        "model.layers.0.proj.scales": scales,
        "model.layers.0.proj.biases": biases,
        "model.layers.0.norm.weight": mx.ones((COLS,), dtype=mx.bfloat16),
    })
    return str(folder)


@unittest.skipUnless(mlx_available(), "needs MLX for quantize/dequantize")
class Bf16ScaleTests(unittest.TestCase):
    def test_bf16_scales_merge_and_stay_bf16(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            a, b = make_mlx_bf16(root / "a", 21), make_mlx_bf16(root / "b", 22)
            qm.merge([a, b], str(root / "merged"), "linear")
            import mlx.core as mx

            saved = mx.load(str(root / "merged" / "model.safetensors"))
            self.assertEqual(saved["model.layers.0.proj.scales"].dtype, mx.bfloat16)
            self.assertEqual(saved["model.layers.0.proj.weight"].dtype, mx.uint32)
            value = mx.dequantize(saved["model.layers.0.proj.weight"], saved["model.layers.0.proj.scales"],
                                 saved["model.layers.0.proj.biases"], group_size=GROUP, bits=BITS)
            mx.eval(value)
            self.assertTrue(bool(mx.all(mx.isfinite(value)).item()))


if __name__ == "__main__":
    unittest.main()
