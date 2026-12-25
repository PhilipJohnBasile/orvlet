# SPDX-License-Identifier: Apache-2.0
"""Row 2786: each merge method against hand-computed values, refusals and report ordering."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from safetensors.numpy import load_file, save_file

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_merge as om
import orvlet_merge_methods as mm

CONFIG = {"model_type": "tiny", "architectures": ["TinyForCausalLM"], "hidden_size": 4, "vocab_size": 3}


def make(root, name, tensors, config=None, tokenizer="tok"):
    folder = Path(root) / name
    folder.mkdir()
    (folder / "config.json").write_text(json.dumps(config or CONFIG))
    (folder / "tokenizer.json").write_text(tokenizer)
    save_file({k: np.asarray(v, dtype=np.float32) for k, v in tensors.items()}, str(folder / "model.safetensors"))
    return str(folder)


def layers(scale=0.0):
    return {"model.layers.0.w": [[1.0, 2.0], [3.0, 4.0]], "model.layers.1.w": [10.0, 20.0], "embed": [[1.0]]} if not scale else {}


class MethodMath(unittest.TestCase):
    def test_linear_normalizes_weights(self):
        out = mm.linear([np.array([1.0, 3.0]), np.array([3.0, 5.0])], [1.0, 3.0])
        np.testing.assert_allclose(out, [2.5, 4.5])

    def test_slerp_orthogonal_midpoint(self):
        out = mm.slerp(np.array([1.0, 0.0]), np.array([0.0, 1.0]), 0.5)
        np.testing.assert_allclose(out, [np.sqrt(0.5), np.sqrt(0.5)], atol=1e-6)

    def test_slerp_endpoints_and_parallel_fallback(self):
        a, b = np.array([1.0, 0.0]), np.array([0.0, 2.0])
        np.testing.assert_allclose(mm.slerp(a, b, 0.0), a, atol=1e-6)
        np.testing.assert_allclose(mm.slerp(a, b, 1.0), b, atol=1e-6)
        np.testing.assert_allclose(mm.slerp(a, 2 * a, 0.5), 1.5 * a)

    def test_task_arithmetic(self):
        base = np.array([1.0, 1.0])
        out = mm.task_arithmetic(base, [np.array([2.0, 1.0]), np.array([1.0, 4.0])], [1.0, 1.0], 0.5)
        np.testing.assert_allclose(out, [1.5, 2.5])

    def test_ties_trim_elect_and_disjoint_mean(self):
        base = np.zeros(4)
        a = np.array([4.0, 1.0, -3.0, 0.1])
        b = np.array([2.0, -5.0, 3.0, 0.2])
        # density 0.5 keeps 2 of 4: a -> [4, 0, -3, 0]; b -> [0, -5, 3, 0]
        # sums [4, -5, 0, 0] -> signs [+, -, 0, 0]; agree: idx0 a only, idx1 b only
        out = mm.ties(base, [a, b], 0.5, 1.0)
        np.testing.assert_allclose(out, [4.0, -5.0, 0.0, 0.0])

    def test_ties_conflict_average(self):
        base = np.zeros(2)
        out = mm.ties(base, [np.array([6.0, 1.0]), np.array([2.0, -9.0]), np.array([-1.0, -9.0])], 1.0, 1.0)
        # idx0 sum +7: mean of 6 and 2 = 4; idx1 sum -17: mean of -9,-9 = -9
        np.testing.assert_allclose(out, [4.0, -9.0])

    def test_dare_zero_drop_equals_task_arithmetic_and_rescales(self):
        base = np.ones(1000, dtype=np.float32)
        t = base + 1.0
        np.testing.assert_allclose(mm.dare(base, [t], [1.0], 0.0, 1.0, 1, "x"), t)
        out = mm.dare(base, [t], [1.0], 0.5, 1.0, 1, "x")
        self.assertTrue(set(np.unique(out - base).round(5)) <= {0.0, 2.0})
        self.assertTrue(0.4 < float(np.mean(out != base)) < 0.6)
        np.testing.assert_array_equal(out, mm.dare(base, [t], [1.0], 0.5, 1.0, 1, "x"))
        self.assertFalse(np.array_equal(out, mm.dare(base, [t], [1.0], 0.5, 1.0, 2, "x")))

    def test_model_stock_two_models(self):
        base = np.zeros(2)
        a, b = np.array([1.0, 0.0]), np.array([1.0, 1.0])
        cos = 1 / np.sqrt(2)
        t = 2 * cos / (1 + cos)
        np.testing.assert_allclose(mm.model_stock(base, [a, b]), t * np.array([1.0, 0.5]), atol=1e-6)

    def test_hybrid_module_split_applies_distinct_early_late_ratios_and_preserves_frozen_sha256(self):
        # Raw BF16 bytes + float32 decay/MTP tensors must be preserved byte-for-byte from freeze_source=0
        a_log_bytes = b"\x01\x02\x03\x04\x05\x06\x07\x08"
        mtp_weight = np.array([[0.125, -0.875], [1.5, 3.25]], dtype=np.float32)
        model_a = {
            "embed_tokens.weight": np.array([[2.0, 4.0]], dtype=np.float32),
            "model.layers.0.linear_attn.in_proj.weight": np.array([[10.0, 20.0]], dtype=np.float32),
            "model.layers.0.linear_attn.A_log": a_log_bytes,
            "model.layers.0.linear_attn.dt_bias": np.array([0.33, -0.66], dtype=np.float32),
            "model.layers.0.linear_attn.conv1d.weight": np.array([[1.0, 0.5, 0.25, 0.125]], dtype=np.float32),
            "model.layers.3.self_attn.q_proj.weight": np.array([[10.0, 20.0]], dtype=np.float32),
            "model.layers.3.mlp.down_proj.weight": np.array([[4.0, 8.0]], dtype=np.float32),
            "mtp.0.proj.weight": mtp_weight,
        }
        model_b = {
            "embed_tokens.weight": np.array([[6.0, 8.0]], dtype=np.float32),
            "model.layers.0.linear_attn.in_proj.weight": np.array([[30.0, 40.0]], dtype=np.float32),
            "model.layers.0.linear_attn.A_log": b"\xff\xff\xff\xff\x00\x00\x00\x00",
            "model.layers.0.linear_attn.dt_bias": np.array([9.99, 9.99], dtype=np.float32),
            "model.layers.0.linear_attn.conv1d.weight": np.array([[9.0, 9.0, 9.0, 9.0]], dtype=np.float32),
            "model.layers.3.self_attn.q_proj.weight": np.array([[30.0, 40.0]], dtype=np.float32),
            "model.layers.3.mlp.down_proj.weight": np.array([[14.0, 18.0]], dtype=np.float32),
            "mtp.0.proj.weight": np.array([[-99.0, -99.0], [-99.0, -99.0]], dtype=np.float32),
        }

        pre_digests = mm.snapshot_frozen_digests(model_a)
        self.assertEqual(
            set(pre_digests.keys()),
            {
                "model.layers.0.linear_attn.A_log",
                "model.layers.0.linear_attn.dt_bias",
                "model.layers.0.linear_attn.conv1d.weight",
                "mtp.0.proj.weight",
            },
        )

        merged, report = mm.hybrid_module_split_merge(
            [model_a, model_b],
            split_layer=2,
            early_method="linear",
            late_method="linear",
            early_weights=[0.8, 0.2],
            late_weights=[0.2, 0.8],
            shared_weights=[0.5, 0.5],
            freeze_source=0,
            verify_sha256=True,
        )

        # Early recurrent layer uses 80/20: 0.8 * [10, 20] + 0.2 * [30, 40] = [14, 24]
        np.testing.assert_allclose(merged["model.layers.0.linear_attn.in_proj.weight"], [[14.0, 24.0]])
        # Late attention/MLP layers use 20/80: 0.2 * [10, 20] + 0.8 * [30, 40] = [26, 36]
        np.testing.assert_allclose(merged["model.layers.3.self_attn.q_proj.weight"], [[26.0, 36.0]])
        np.testing.assert_allclose(merged["model.layers.3.mlp.down_proj.weight"], [[12.0, 16.0]])
        # Shared embed uses 50/50
        np.testing.assert_allclose(merged["embed_tokens.weight"], [[4.0, 6.0]])

        # Frozen tensors match SHA-256 digests byte-for-byte
        self.assertTrue(report["sha256Verified"])
        self.assertEqual(report["frozenDigestsBefore"], pre_digests)
        self.assertEqual(report["frozenDigestsAfter"], pre_digests)
        self.assertEqual(merged["model.layers.0.linear_attn.A_log"], a_log_bytes)

        # Negative control: perturbing a frozen tensor by 1 ULP or missing key triggers FrozenTensorTamperedError
        tampered = dict(merged)
        perturbed_mtp = merged["mtp.0.proj.weight"].copy()
        perturbed_mtp[0, 0] = np.nextafter(perturbed_mtp[0, 0], np.float32(100.0))
        tampered["mtp.0.proj.weight"] = perturbed_mtp
        with self.assertRaises(mm.FrozenTensorTamperedError):
            mm.verify_frozen_digests(pre_digests, tampered)

        missing = dict(merged)
        del missing["model.layers.0.linear_attn.dt_bias"]
        with self.assertRaises(mm.FrozenTensorTamperedError):
            mm.verify_frozen_digests(pre_digests, missing)


class Checkpoints(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.addCleanup(self.tmp.cleanup)
        self.base = make(self.root, "base", layers())

    def variant(self, name, **delta):
        t = {k: np.asarray(v, dtype=np.float32) for k, v in layers().items()}
        for key, d in delta.items():
            t[key.replace("_", ".")] = t[key.replace("_", ".")] + d
        return make(self.root, name, t)

    def test_linear_writes_loadable_checkpoint_and_ordered_report(self):
        a = self.variant("a", model_layers_1_w=np.array([4.0, 4.0]))
        b = self.variant("b", model_layers_0_w=np.array([[2.0, 2.0], [2.0, 2.0]]))
        out = str(Path(self.root) / "out")
        report = om.merge([a, b], out, "linear")
        merged = load_file(str(Path(out) / "model.safetensors"))
        np.testing.assert_allclose(merged["model.layers.1.w"], [12.0, 22.0])
        np.testing.assert_allclose(merged["model.layers.0.w"], [[2.0, 3.0], [4.0, 5.0]])
        self.assertTrue((Path(out) / "config.json").is_file() and (Path(out) / "tokenizer.json").is_file())
        values = [r["maxRelativeDifference"] for r in report["tensorsByDifference"]]
        self.assertEqual(values, sorted(values, reverse=True))
        self.assertEqual(report["tensorsByDifference"][0]["name"], "model.layers.0.w")  # only b differs from the reference a, on layer 0
        self.assertEqual(report["tensorsByDifference"][-1]["name"], "embed")
        self.assertEqual(json.loads((Path(out) / "merge_report.json").read_text())["format"], om.REPORT_FORMAT)
        self.assertFalse(Path(out + ".partial").exists())

    def test_task_arithmetic_through_files_with_base_reference(self):
        a = self.variant("a", embed=np.array([[1.0]]))
        b = self.variant("b", embed=np.array([[3.0]]))
        out = str(Path(self.root) / "out")
        report = om.merge([a, b], out, "task_arithmetic", base_dir=self.base, params={"scale": 0.5})
        np.testing.assert_allclose(load_file(str(Path(out) / "model.safetensors"))["embed"], [[3.0]])
        self.assertEqual(report["reference"], self.base)

    def test_bf16_round_trip(self):
        values = np.array([1.0, -2.5, 3.140625, 1e-3], dtype=np.float32)
        back = om._bf16_to_f32(om._f32_to_bf16(values).tobytes())
        np.testing.assert_allclose(back, values, rtol=1 / 128)
        np.testing.assert_array_equal(om._bf16_to_f32(om._f32_to_bf16(np.array([1.0, 2.0], dtype=np.float32)).tobytes()), [1.0, 2.0])

    def refused(self, *args, **kwargs):
        out = str(Path(self.root) / "refused")
        with self.assertRaises(om.MergeRefused) as caught:
            om.merge(*args[:1], out, *args[1:], **kwargs)
        self.assertFalse(Path(out).exists() or Path(out + ".partial").exists())
        return str(caught.exception)

    def test_refuses_architecture_shape_tokenizer(self):
        arch = make(self.root, "arch", layers(), config=dict(CONFIG, hidden_size=8))
        self.assertIn("hidden_size", self.refused([self.base, arch], "linear"))
        t = layers()
        t["embed"] = [[1.0], [2.0]]
        shape = make(self.root, "shape", t)
        self.assertIn("Shape mismatch for embed", self.refused([self.base, shape], "linear"))
        names = make(self.root, "names", {"other": [1.0]})
        self.assertIn("Tensor names differ", self.refused([self.base, names], "linear"))
        tok = make(self.root, "tok", layers(), tokenizer="different")
        self.assertIn("Tokenizer mismatch", self.refused([self.base, tok], "linear"))

    def test_refuses_bad_requests(self):
        a, b = self.variant("a"), self.variant("b")
        c, d, e = self.variant("c"), self.variant("d"), self.variant("e")
        self.assertIn("two to four", self.refused([a], "linear"))
        self.assertIn("two to four", self.refused([a, b, c, d, e], "linear"))
        self.assertIn("exactly two", self.refused([a, b, c], "slerp"))
        self.assertIn("needs a base", self.refused([a, b], "ties"))
        self.assertIn("does not take per-model weights", self.refused([a, b], "ties", base_dir=self.base, weights=[1, 1]))
        self.assertIn("Unknown merge method", self.refused([a, b], "average"))
        self.assertIn("already exists", self.refused_existing(a, b))

    def refused_existing(self, a, b):
        out = Path(self.root) / "exists"
        out.mkdir()
        with self.assertRaises(om.MergeRefused) as caught:
            om.merge([a, b], str(out), "linear")
        return str(caught.exception)

    def test_four_models_each_method_runs(self):
        models = [self.variant(n, embed=np.array([[float(i + 1)]])) for i, n in enumerate("abcd")]
        for method in mm.METHODS:
            if method == "slerp":
                continue
            out = str(Path(self.root) / ("out-" + method))
            report = om.merge(models, out, method, base_dir=self.base if method in mm.NEEDS_BASE else None, params={"seed": 3})
            self.assertEqual(report["tensorCount"], 3)
            self.assertEqual(len(load_file(str(Path(out) / "model.safetensors"))), 3)


if __name__ == "__main__":
    unittest.main()
