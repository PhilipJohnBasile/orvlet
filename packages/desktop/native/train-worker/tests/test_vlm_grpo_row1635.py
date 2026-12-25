# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""CPU-only tests for GRPO vision-language admission and dataset checks (row 1635)."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import orvlet_grpo as grpo  # noqa: E402
import orvlet_vlm_grpo as vlm_grpo  # noqa: E402
from vlm_grpo_fixture_row1635 import build_fixture  # noqa: E402


def make_model(root, model_type="smolvlm", vision=True, drop=()):
    root.mkdir(parents=True, exist_ok=True)
    config = {"model_type": model_type, "image_token_id": 49190}
    if vision:
        config["vision_config"] = {"depth": 1}
    files = {"config.json": json.dumps(config), "tokenizer.json": "{}", "tokenizer_config.json": "{}",
             "preprocessor_config.json": "{}", "chat_template.json": "{}"}
    for name, text in files.items():
        if name not in drop:
            (root / name).write_text(text)
    return root


def hp(**overrides):
    value = dict(vlm_grpo.DEFAULT_HYPERPARAMETERS)
    value.update(overrides)
    return value


class GrpoVisionAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.data = build_fixture(self.root / "data", train_per_task=1, eval_per_task=1, tasks=("count", "color", "shape"))

    def tearDown(self):
        self.temporary.cleanup()

    def job(self, model, data=None, **overrides):
        return {"modelPath": str(model), "datasetDirectory": str(data or self.data), "adapterDirectory": str(self.root / "a"),
                "hyperparameters": hp(**overrides)}

    def codes(self, result):
        return sorted({r["code"] for r in result["rejections"]})

    def test_admits_smolvlm_with_fixture(self):
        result = vlm_grpo.admit(self.job(make_model(self.root / "m")))
        self.assertTrue(result["admitted"], result["rejections"])
        self.assertEqual(result["dataset"]["splits"], {"train": 3, "eval": 3})
        self.assertEqual(result["dataset"]["licenses"], {"orvlet-generated-fixture": 6})

    def test_grpo_qualification_is_separate_from_sft(self):
        # qwen3_vl is SFT-qualified (row 1557) but has no GRPO receipt; text-only models are refused.
        self.assertEqual(self.codes(vlm_grpo.admit(self.job(make_model(self.root / "q", model_type="qwen3_vl")))), ["unsupported-architecture"])
        self.assertEqual(self.codes(vlm_grpo.admit(self.job(make_model(self.root / "t", vision=False)))), ["not-vision-language"])

    def test_missing_processor_assets(self):
        result = vlm_grpo.admit(self.job(make_model(self.root / "m", drop=("preprocessor_config.json",))))
        self.assertEqual(self.codes(result), ["missing-processor-assets"])

    def test_hyperparameter_bounds(self):
        model = make_model(self.root / "m")
        for name, value in (("groupSize", 1), ("groupSize", 9), ("temperature", 0.0), ("clipEpsilon", 0.5),
                            ("klCoefficient", 2), ("epochs", 5), ("maxNewTokens", 0), ("batchSize", 0)):
            with self.subTest(name=name, value=value):
                self.assertEqual(self.codes(vlm_grpo.admit(self.job(model, **{name: value}))), ["invalid-hyperparameters"])

    def rewrite(self, split, mutate):
        path = self.data / ("%s.jsonl" % split)
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        rows = mutate(rows)
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))

    def test_unlicensed_and_missing_image_and_text_records(self):
        model = make_model(self.root / "m")
        self.rewrite("train", lambda rows: [dict(rows[0], license={"spdx": "proprietary", "source": "x"})] + rows[1:])
        self.assertIn("unlicensed-data", self.codes(vlm_grpo.admit(self.job(model))))
        self.data = build_fixture(self.root / "d2", train_per_task=1, eval_per_task=1, tasks=("count", "color", "shape"))
        self.rewrite("train", lambda rows: [dict(rows[0], image="images/none.png")] + rows[1:])
        self.assertIn("modality-mismatch", self.codes(vlm_grpo.admit(self.job(model))))
        self.data = build_fixture(self.root / "d3", train_per_task=1, eval_per_task=1, tasks=("count", "color", "shape"))
        self.rewrite("eval", lambda rows: [dict(rows[0], modality="text")] + rows[1:])
        self.assertIn("modality-mismatch", self.codes(vlm_grpo.admit(self.job(model))))
        self.data = build_fixture(self.root / "d4", train_per_task=1, eval_per_task=1, tasks=("count", "color", "shape"))
        self.rewrite("train", lambda rows: [dict(rows[0], modality="video-text")] + rows[1:])
        self.assertIn("unsupported-modality", self.codes(vlm_grpo.admit(self.job(model))))

    def test_outside_image_and_overlapping_ids_and_empty_answer(self):
        model = make_model(self.root / "m")
        (self.root / "outside.png").write_bytes((self.data / "images" / "train-count-0.png").read_bytes())
        self.rewrite("train", lambda rows: [dict(rows[0], image="../outside.png")] + rows[1:])
        self.assertIn("modality-mismatch", self.codes(vlm_grpo.admit(self.job(model))))
        self.data = build_fixture(self.root / "d2", train_per_task=1, eval_per_task=1, tasks=("count", "color", "shape"))
        first_train = json.loads((self.data / "train.jsonl").read_text().splitlines()[0])
        self.rewrite("eval", lambda rows: [dict(rows[0], id=first_train["id"])] + rows[1:])
        self.assertIn("invalid-dataset", self.codes(vlm_grpo.admit(self.job(model))))
        self.data = build_fixture(self.root / "d3", train_per_task=1, eval_per_task=1, tasks=("count", "color", "shape"))
        self.rewrite("train", lambda rows: [dict(rows[0], answer="  ")] + rows[1:])
        self.assertIn("invalid-dataset", self.codes(vlm_grpo.admit(self.job(model))))

    def test_batch_larger_than_train_split_is_refused(self):
        data = build_fixture(self.root / "small", train_per_task=1, eval_per_task=1, tasks=("count",))
        result = vlm_grpo.admit(self.job(make_model(self.root / "m"), data=data, batchSize=2))
        self.assertIn("invalid-dataset", self.codes(result))

    def test_reward_is_the_shared_exact_match(self):
        self.assertEqual(grpo.exact_match_reward("3", " 3 "), 1.0)
        self.assertEqual(grpo.exact_match_reward("3", "3."), 0.0)
        self.assertEqual(grpo.exact_match_reward("3", "There are 3 shapes."), 0.0)
        self.assertIsNone(grpo.group_advantages([1.0, 1.0, 1.0, 1.0]))

    def test_fixture_is_deterministic(self):
        a = build_fixture(self.root / "x", train_per_task=1, eval_per_task=1, tasks=("count", "color", "shape"), seed=7)
        b = build_fixture(self.root / "y", train_per_task=1, eval_per_task=1, tasks=("count", "color", "shape"), seed=7)
        self.assertEqual((a / "train.jsonl").read_text(), (b / "train.jsonl").read_text())
        for name in sorted(p.name for p in (a / "images").iterdir()):
            self.assertEqual((a / "images" / name).read_bytes(), (b / "images" / name).read_bytes())


if __name__ == "__main__":
    unittest.main()
