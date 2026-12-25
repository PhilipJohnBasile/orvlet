# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""CPU-only tests for vision-language adapter admission and bundle integrity (row 1557)."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import orvlet_vlm_training as vlm  # noqa: E402
from vlm_fixture_row1557 import build_fixture  # noqa: E402

HP = {"rank": 8, "alpha": 16, "dropout": 0.0, "learningRate": 1e-4, "iterations": 10, "seed": 1,
      "maxSequenceLength": 256, "targetModules": None}


def make_model(root, model_type="qwen3_vl", vision=True, drop=()):
    root.mkdir(parents=True, exist_ok=True)
    config = {"model_type": model_type, "image_token_id": 7}
    if vision:
        config["vision_config"] = {"depth": 1}
    files = {"config.json": json.dumps(config), "tokenizer.json": "{}", "tokenizer_config.json": "{}",
             "preprocessor_config.json": "{}", "chat_template.jinja": "{{ x }}"}
    for name, text in files.items():
        if name not in drop:
            (root / name).write_text(text)
    return root


class AdmissionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.data = build_fixture(self.root / "data", train_per_class=1, eval_per_class=1)

    def tearDown(self):
        self.temporary.cleanup()

    def job(self, model, hp=None, data=None):
        return {"modelPath": str(model), "datasetDirectory": str(data or self.data), "adapterDirectory": str(self.root / "a"),
                "hyperparameters": hp or HP}

    def codes(self, result):
        return sorted({r["code"] for r in result["rejections"]})

    def test_admits_supported_job(self):
        result = vlm.admit(self.job(make_model(self.root / "m")))
        self.assertTrue(result["admitted"], result["rejections"])
        self.assertEqual(result["dataset"]["licenses"], {"orvlet-generated-fixture": result["dataset"]["splits"]["train"] + result["dataset"]["splits"]["eval-image"] + result["dataset"]["splits"]["eval-text"]})

    def test_inference_only_and_text_only_models(self):
        self.assertEqual(self.codes(vlm.admit(self.job(make_model(self.root / "m", model_type="idefics3")))), ["unsupported-architecture"])
        self.assertEqual(self.codes(vlm.admit(self.job(make_model(self.root / "t", vision=False)))), ["not-vision-language"])

    def test_missing_processor_assets_are_named(self):
        result = vlm.admit(self.job(make_model(self.root / "m", drop=("preprocessor_config.json",))))
        self.assertEqual(self.codes(result), ["missing-processor-assets"])
        self.assertIn("preprocessor_config.json", result["rejections"][0]["message"])

    def test_target_modules_and_ranges(self):
        model = make_model(self.root / "m")
        bad = vlm.admit(self.job(model, dict(HP, targetModules=["q_proj", "merger", "embed_tokens"])))
        self.assertEqual(self.codes(bad), ["unsupported-target-module"])
        self.assertEqual(self.codes(vlm.admit(self.job(model, dict(HP, rank=0)))), ["invalid-hyperparameters"])

    def rewrite(self, name, edit):
        path = self.data / name
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        rows = edit(rows)
        path.write_text("".join(json.dumps(r) + "\n" for r in rows))

    def test_dataset_rejections(self):
        model = make_model(self.root / "m")

        def first_image(rows):
            return next(r for r in rows if r["modality"] == "image-text")

        def no_image(rows):
            first_image(rows).pop("image")
            return rows

        self.rewrite("train.jsonl", no_image)
        self.assertEqual(self.codes(vlm.admit(self.job(model))), ["modality-mismatch"])
        build_fixture(self.data, train_per_class=1, eval_per_class=1)

        def escape(rows):
            first_image(rows)["image"] = "../outside.png"
            return rows

        self.rewrite("train.jsonl", escape)
        self.assertEqual(self.codes(vlm.admit(self.job(model))), ["modality-mismatch"])
        build_fixture(self.data, train_per_class=1, eval_per_class=1)

        def unlicensed(rows):
            first_image(rows)["license"] = {"spdx": "GPL-3.0-only", "source": "somewhere"}
            return rows

        self.rewrite("train.jsonl", unlicensed)
        self.assertEqual(self.codes(vlm.admit(self.job(model))), ["unlicensed-data"])
        build_fixture(self.data, train_per_class=1, eval_per_class=1)

        def video(rows):
            first_image(rows)["modality"] = "video-text"
            return rows

        self.rewrite("train.jsonl", video)
        self.assertIn("unsupported-modality", self.codes(vlm.admit(self.job(model))))
        build_fixture(self.data, train_per_class=1, eval_per_class=1)

        def duplicate(rows):
            rows[0]["id"] = "eval-text-0"
            return rows

        self.rewrite("train.jsonl", duplicate)
        self.assertEqual(self.codes(vlm.admit(self.job(model))), ["invalid-dataset"])

    def test_symlinked_image_cannot_escape_dataset(self):
        outside = self.root / "outside.png"
        (self.data / "images" / "train-red-0.png").replace(outside)
        (self.data / "images" / "train-red-0.png").symlink_to(outside)
        result = vlm.admit(self.job(make_model(self.root / "m")))
        self.assertIn("modality-mismatch", self.codes(result))


class BundleTests(unittest.TestCase):
    def test_export_verifies_and_tamper_is_detected(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            source = root / "a"
            source.mkdir()
            (source / vlm.ADAPTER_NAME).write_bytes(b"weights")
            (source / vlm.ADAPTER_CONFIG_NAME).write_text("{}")
            (source / vlm.MANIFEST_NAME).write_text(json.dumps({"bundle": vlm.bundle_digests(source)}))
            digests = vlm.export_bundle(source, root / "b")
            self.assertEqual(digests, vlm.bundle_digests(source))
            (root / "b" / vlm.ADAPTER_NAME).write_bytes(b"weighTs")
            with self.assertRaises(ValueError):
                vlm.verify_bundle(root / "b")


class CompatShimTests(unittest.TestCase):
    def test_array_repeat_count_is_converted(self):
        try:
            import mlx.core as mx
        except ImportError:
            self.skipTest("mlx is not installed")
        original = mx.repeat
        try:
            vlm.install_mlx_compat()
            out = mx.repeat(mx.array([5]), mx.array(3))
            self.assertEqual(out.tolist(), [5, 5, 5])
            self.assertEqual(mx.repeat(mx.array([1, 2]), 2).tolist(), [1, 1, 2, 2])
        finally:
            mx.repeat = getattr(original, "_orvlet_original", original)


class NormalizationTests(unittest.TestCase):
    def test_normalize(self):
        self.assertEqual(vlm.normalize_answer(" K7. "), "k7")
        self.assertEqual(vlm.normalize_answer("Paris!"), "paris")


if __name__ == "__main__":
    unittest.main()
