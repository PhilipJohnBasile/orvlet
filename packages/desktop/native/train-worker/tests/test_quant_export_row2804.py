# SPDX-License-Identifier: Apache-2.0
"""Row 2804: GPTQ packing, error-compensated quantization, AWQ group search and the loader-side unpack."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import orvlet_quant_export as qe  # noqa: E402


class PackingTests(unittest.TestCase):
    def test_pack_and_unpack_round_trip_for_four_and_eight_bits(self):
        rng = np.random.default_rng(1)
        for bits in (4, 8):
            values = rng.integers(0, 1 << bits, size=(8, 256), dtype=np.int64)
            packed = qe._pack(values.T, bits)
            self.assertEqual(packed.dtype, np.int32)
            self.assertEqual(packed.shape, (256, 8 * bits // 32))
            np.testing.assert_array_equal(qe._unpack(packed, bits, None), values.T)


class QuantizationTests(unittest.TestCase):
    def weight(self, seed=2):
        rng = np.random.default_rng(seed)
        return rng.standard_normal((64, 128)).astype(np.float32)

    def test_gptq_beats_plain_round_to_nearest_on_a_skewed_hessian(self):
        weight = self.weight()
        rng = np.random.default_rng(3)
        # An ill-conditioned Hessian makes naive rounding lose most of one direction; GPTQ compensates for it.
        basis = np.linalg.qr(rng.standard_normal((128, 128)))[0]
        hessian = (basis * np.logspace(0, -3, 128)) @ basis.T
        quantized, codes, scale, zero = qe.gptq_quantize(weight, hessian, 4, 32)
        plain_scale, plain_zero = qe.group_scales(weight, 4, 32)
        plain, _ = qe.quantize_grouped(weight, plain_scale, plain_zero, 4, 32)
        # GPTQ minimises the layer's output error (H-weighted), not the plain Frobenius norm.
        def output_error(candidate):
            delta = (candidate - weight).astype(np.float64)
            return float(np.einsum("ij,jk,ik->", delta, hessian, delta))

        self.assertLess(output_error(quantized), output_error(plain))
        self.assertLess(float(np.linalg.norm(quantized - weight) / np.linalg.norm(weight)), 0.2)
        self.assertEqual(codes.dtype, np.int64)
        self.assertEqual(scale.shape, (64, 4))
        np.testing.assert_array_equal(codes.min(axis=1) >= 0, np.ones(64, dtype=bool))

    def test_gptq_stays_close_on_a_rank_deficient_hessian(self):
        # Few calibration rows than input features (the real-run shape) must not amplify into the weight.
        weight = self.weight(7)
        rng = np.random.default_rng(8)
        activations = rng.standard_normal((16, 128))
        activations[:, 5] *= 30.0
        hessian = activations.T @ activations / 16
        quantized, _codes, _scale, _zero = qe.gptq_quantize(weight, hessian, 4, 32)
        self.assertLess(float(np.linalg.norm(quantized - weight) / np.linalg.norm(weight)), 0.3)
        delta = (quantized - weight).astype(np.float64)
        self.assertLess(float(np.einsum("ij,jk,ik->", delta, hessian, delta)), float(np.einsum("ij,jk,ik->", weight.astype(np.float64), hessian, weight.astype(np.float64))))

    def test_gptq_eight_bit_is_nearly_lossless(self):
        weight = self.weight(4)
        hessian = np.eye(128, dtype=np.float64)
        quantized, _codes, _scale, _zero = qe.gptq_quantize(weight, hessian, 8, 64)
        self.assertLess(float(np.linalg.norm(quantized - weight) / np.linalg.norm(weight)), 0.01)

    def test_awq_search_lowers_the_activation_weighted_error_of_its_groups(self):
        weight = self.weight(5)
        rng = np.random.default_rng(6)
        activations = np.abs(rng.standard_normal((512, 128))).astype(np.float32)
        activations[:, 3] *= 20.0
        quantized, codes, scale, zero, shrink = qe.awq_quantize(weight, activations, 4, 32)
        plain_scale, plain_zero = qe.group_scales(weight, 4, 32)
        plain, _ = qe.quantize_grouped(weight, plain_scale, plain_zero, 4, 32)
        channel_weight = np.mean(activations, axis=0) + 1e-8

        def weighted(candidate):
            return float(np.sum(channel_weight[None, :] * (candidate - weight) ** 2))
        self.assertLess(weighted(quantized), weighted(plain))
        self.assertLessEqual(shrink, 1.0)
        self.assertEqual(scale.shape, (64, 4))


class LoadExportTests(unittest.TestCase):
    def test_bfloat16_passthrough_tensors_load_as_float32(self):
        try:
            import mlx.core as mx
        except ImportError:
            self.skipTest("needs mlx")
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "config.json").write_text(json.dumps({"quantization_config": {"bits": 4, "group_size": 64}}))
            mx.save_safetensors(str(root / "model.safetensors"),
                                {"model.norm.weight": mx.array([1.5, -2.25], dtype=mx.bfloat16)},
                                metadata={"format": "pt"})
            weights, _config, bits, group = qe.load_export(root)
            self.assertEqual((bits, group), (4, 64))
            self.assertEqual(weights["model.norm.weight"].dtype, np.float32)
            np.testing.assert_array_equal(weights["model.norm.weight"], np.array([1.5, -2.25], dtype=np.float32))


class RefusalTests(unittest.TestCase):
    def test_bits_group_and_calibration_are_validated_before_any_write(self):
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder) / "calibration.jsonl"
            config.write_text("".join(json.dumps({"text": "row %d has a few words in it" % index}) + "\n" for index in range(5)))
            with self.assertRaises(qe.ExportRefused) as bits:
                qe.export("/nonexistent", str(Path(folder) / "out"), method="gptq", bits=3, group_size=128, calibration_path=str(config))
            self.assertIn("4 or 8 bits", str(bits.exception))
            with self.assertRaises(qe.ExportRefused):
                qe.export("/nonexistent", str(Path(folder) / "out"), method="exl3", bits=4, group_size=128, calibration_path=str(config))
            with self.assertRaises(qe.ExportRefused):
                qe.export("/nonexistent", str(Path(folder) / "out"), method="gptq", bits=4, group_size=16, calibration_path=str(config))

    def test_a_missing_calibration_path_is_refused(self):
        with self.assertRaises(qe.ExportRefused):
            qe.export("/nonexistent", "/tmp/row2804-out", method="gptq", bits=4, group_size=128, calibration_path=None)


class GateAndAwqFormatTests(unittest.TestCase):
    def test_awq_pack_round_trips_and_uses_the_interleaved_order(self):
        values = np.arange(16, dtype=np.int64).reshape(1, 16) % 16
        packed = qe._pack_awq(values)
        self.assertEqual(packed.shape, (1, 2))
        np.testing.assert_array_equal(qe._unpack_awq(packed), values)
        # AutoAWQ order [0,2,4,6,1,3,5,7]: nibble slot 1 of the first word holds output column 2.
        self.assertEqual((int(packed.view(np.uint32)[0, 0]) >> 4) & 0xF, 2)

    def test_gate_accepts_within_loss_and_rtn_relative_kl_and_refuses_otherwise(self):
        good = {"lossRatio": 1.01, "meanKL": 0.40, "rtnKL": 0.0, "rtnMeanKL": 0.45}
        self.assertTrue(qe.gate(good)["accepted"])
        self.assertFalse(qe.gate({**good, "meanKL": 0.80})["accepted"])
        self.assertFalse(qe.gate({**good, "lossRatio": 1.2})["accepted"])
        self.assertTrue(qe.gate({"lossRatio": 1.0, "meanKL": 0.04, "rtnMeanKL": 0.001})["accepted"])
        self.assertFalse(qe.gate({"lossRatio": 1.0, "meanKL": 0.06, "rtnMeanKL": 0.001})["accepted"])

    def test_awq_refuses_eight_bit_before_loading_anything(self):
        with self.assertRaises(qe.ExportRefused):
            qe.export("/nonexistent", "/tmp/never-written-row2804", "awq", 8, 64, "/nonexistent.jsonl")


class ExportCheckedRefusalTests(unittest.TestCase):
    def _run(self, loss_ratio, env_limit=None):
        import os
        import tempfile
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            rows = Path(tmp) / "rows.jsonl"
            rows.write_text("".join(json.dumps({"text": "row %d of the held out and calibration text" % i}) + "\n" for i in range(16)))
            out = Path(tmp) / "export"

            def fake_export(model, directory, *args, **kwargs):
                Path(directory).mkdir(parents=True)
                (Path(directory) / "model.safetensors").write_bytes(b"x")
                return {"outDirectory": str(directory), "layerCount": 3, "method": "gptq", "bits": 4, "groupSize": 64}

            measurement = {"heldOutRows": 8, "sourceLoss": 5.0, "exportLoss": 5.0 * loss_ratio, "lossRatio": loss_ratio, "meanKL": 0.01, "rtnLoss": 5.0, "rtnMeanKL": 0.01}
            env = {"ORVLET_QUANT_EXPORT_TEST_MAX_LOSS_RATIO": str(env_limit)} if env_limit else {}
            with mock.patch.object(qe, "export", fake_export), mock.patch.object(qe, "measure", lambda *a, **k: measurement), mock.patch.dict(os.environ, env):
                summary = qe.export_checked("/model", str(out), "gptq", 4, 64, str(rows), 8)
            return summary, out.exists()

    def test_a_refused_export_is_deleted_and_reports_no_folder(self):
        summary, exists = self._run(1.20)
        self.assertFalse(summary["acceptance"]["accepted"])
        self.assertIsNone(summary["outDirectory"])
        self.assertFalse(exists)
        self.assertIn("held-out loss", summary["acceptance"]["reasons"][0])

    def test_an_accepted_export_keeps_its_folder(self):
        summary, exists = self._run(1.01)
        self.assertTrue(summary["acceptance"]["accepted"])
        self.assertTrue(exists)

    def test_the_test_only_limit_turns_an_accepted_export_into_a_refused_one(self):
        summary, exists = self._run(1.01, env_limit=1.001)
        self.assertFalse(summary["acceptance"]["accepted"])
        self.assertFalse(exists)


class AwqScaleSearchTests(unittest.TestCase):
    def test_scale_search_never_loses_to_no_scaling_and_wins_with_salient_channels(self):
        rng = np.random.default_rng(11)
        weights = [rng.standard_normal((96, 128)).astype(np.float32) for _ in range(3)]
        x = np.abs(rng.standard_normal((256, 128))).astype(np.float32)
        x[:, :4] *= 25.0  # a few salient input channels, as in real LLM activations
        scales, alpha, error, baseline = qe.awq_channel_scales(x, weights, 4, 32)
        self.assertEqual(scales.shape, (128,))
        self.assertLessEqual(error, baseline)
        self.assertGreater(alpha, 0.0)
        self.assertLess(error, baseline * 0.95)

    def test_folding_one_over_s_into_the_previous_layer_keeps_the_function(self):
        rng = np.random.default_rng(12)
        x = rng.standard_normal((8, 64)).astype(np.float32)
        norm = rng.uniform(0.5, 1.5, 64).astype(np.float32)
        weight = rng.standard_normal((32, 64)).astype(np.float32)
        s = rng.uniform(0.5, 2.0, 64).astype(np.float32)
        before = (x * norm) @ weight.T
        after = (x * (norm / s)) @ (weight * s[None, :]).T
        np.testing.assert_allclose(before, after, rtol=1e-4, atol=1e-4)

    def test_plan_scales_qkv_into_the_input_layernorm_and_down_into_up(self):
        rng = np.random.default_rng(13)
        names = {"m.layers.0.self_attn.q_proj": (64, 64), "m.layers.0.self_attn.k_proj": (32, 64), "m.layers.0.self_attn.v_proj": (32, 64),
                 "m.layers.0.mlp.gate_proj": (128, 64), "m.layers.0.mlp.up_proj": (128, 64), "m.layers.0.mlp.down_proj": (64, 128)}
        weights = {n: rng.standard_normal(shape).astype(np.float32) for n, shape in names.items()}
        acts = {n: np.abs(rng.standard_normal((200, shape[1]))).astype(np.float32) for n, shape in names.items()}
        parameters = {"m.layers.0.input_layernorm.weight": np.ones(64, np.float32), "m.layers.0.post_attention_layernorm.weight": np.ones(64, np.float32)}
        scaled, scaled_acts, replaced, report = qe.awq_scale_plan(weights, acts, parameters, 4, 32)
        self.assertEqual(set(replaced), set(parameters))
        self.assertEqual(len(report), 3)
        # q, k and v share one scale: their input columns were scaled by the same factor the norm divides by.
        s = parameters["m.layers.0.input_layernorm.weight"] / replaced["m.layers.0.input_layernorm.weight"]
        np.testing.assert_allclose(scaled["m.layers.0.self_attn.q_proj"], weights["m.layers.0.self_attn.q_proj"] * s[None, :], rtol=1e-4)
        np.testing.assert_allclose(scaled["m.layers.0.self_attn.v_proj"], weights["m.layers.0.self_attn.v_proj"] * s[None, :], rtol=1e-4)


class TestSeamOnlyTightensTests(unittest.TestCase):
    def _limit(self, raw):
        import os
        from unittest import mock

        with mock.patch.dict(os.environ, {"ORVLET_QUANT_EXPORT_TEST_MAX_LOSS_RATIO": raw}):
            return qe._max_loss_ratio()

    def test_loosening_or_non_finite_values_are_ignored(self):
        for raw in ("100", "nan", "inf", "-inf", "1.0500001", "abc", "0.5", "1.0", "-3"):
            self.assertEqual(self._limit(raw), qe.MAX_LOSS_RATIO, raw)

    def test_a_value_below_the_default_tightens_the_limit(self):
        self.assertAlmostEqual(self._limit("1.001"), 1.001)
        self.assertAlmostEqual(self._limit("1.05"), 1.05)

    def test_unset_uses_the_default(self):
        import os
        from unittest import mock

        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("ORVLET_QUANT_EXPORT_TEST_MAX_LOSS_RATIO", None)
            self.assertEqual(qe._max_loss_ratio(), qe.MAX_LOSS_RATIO)


if __name__ == "__main__":
    unittest.main()


TOKENIZER_SOURCE = os.environ.get("ORVLET_TOKENIZER_MODEL", "")


@unittest.skipUnless(Path(TOKENIZER_SOURCE).is_dir(), "needs the SmolLM tokenizer on the external drive")
class EndToEndExportTests(unittest.TestCase):
    """The export, its independent unpacker and the materialised MLX checkpoint on a tiny real architecture."""

    def test_gptq_export_materialises_into_a_model_mlx_lm_loads(self):
        import mlx.core as mx
        from mlx_lm.utils import load
        from tiny_model import make_tiny_model

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            model = make_tiny_model(root / "tiny", TOKENIZER_SOURCE)
            calibration = root / "calibration.jsonl"
            calibration.write_text("".join(json.dumps({"text": "the harbor master recorded a rising tide at dawn number %d" % index}) + "\n" for index in range(8)))
            out = root / "export"
            summary = qe.export(model, out, method="gptq", bits=4, group_size=32, calibration_path=str(calibration), calibration_rows=8, max_length=32)
            self.assertGreaterEqual(summary["layerCount"], 4)
            config = json.loads((out / "config.json").read_text())
            self.assertEqual(config["quantization_config"]["quant_method"], "gptq")
            weights, _config, _bits, _group = qe.load_export(out)
            self.assertEqual(weights["model.layers.0.self_attn.q_proj.weight"].shape, (64, 64))
            materialized = qe.materialize(out, root / "materialized")
            loaded, _tokenizer = load(materialized)
            ids = mx.array([_tokenizer.encode("the harbor master")])
            logits = loaded(ids)
            mx.eval(logits)
            self.assertEqual(logits.shape, (1, ids.shape[1], 49152))
            self.assertTrue(bool(mx.all(mx.isfinite(logits)).item()))

    def test_a_quantized_input_is_refused(self):
        import mlx.core as mx
        from mlx_lm.utils import load, quantize_model, save
        from tiny_model import make_tiny_model

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            model_folder = make_tiny_model(root / "tiny", TOKENIZER_SOURCE)
            model, _tokenizer, config = load(model_folder, return_config=True)
            quantized, quantized_config = quantize_model(model, config, 32, 4)
            save(root / "quantized", model_folder, quantized, _tokenizer, quantized_config)
            calibration = root / "calibration.jsonl"
            calibration.write_text("".join(json.dumps({"text": "a short calibration row %d" % index}) + "\n" for index in range(8)))
            with self.assertRaises(qe.ExportRefused) as refused:
                qe.export(root / "quantized", root / "out", "gptq", 4, 32, str(calibration))
            self.assertIn("dequantize", str(refused.exception))
