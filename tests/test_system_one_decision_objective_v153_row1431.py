# SPDX-License-Identifier: Apache-2.0
"""CPU contract tests for the row-1431 candidate-decision objective."""

import json
import hashlib
import math
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

WORKER = Path(__file__).resolve().parents[1] / "packages/desktop/native/train-worker"
sys.path.insert(0, str(WORKER))

import orvlet_decision as decision
import orvlet_decision_eval_row1431 as decision_eval


def prompt(state="A customer paid twice.", question="Which outcome applies?", options=(
    ("refund", "Return the duplicate payment"),
    ("support", "Help with product use"),
)):
    lines = [f"{decision.LABELS[index]}: {key} — {description}" for index, (key, description) in enumerate(options)]
    return (
        decision.PROMPT_START + state + decision.STATE_QUESTION + question + decision.QUESTION_OPTIONS
        + "\n".join(lines) + decision.PROMPT_END
    )


class DecisionContractTests(unittest.TestCase):
    def test_parses_exact_system_one_prompt_and_candidate_order(self):
        self.assertEqual(decision.parse_prompt(prompt()), ("A", "B"))
        self.assertEqual(decision.parse_record({"prompt": prompt(), "completion": "B"}, "train", 1)[1], "B")


    def test_refuses_prompts_outside_the_training_contract(self):
        bad_prompts = [
            "A customer paid twice.",
            prompt(options=(("a", "first"),)),
            prompt(options=(("same", "first"), ("same", "second"))),
            prompt(options=(("a", "has\nnewline"), ("b", "second"))),
            prompt().replace("B:", "C:", 1),
            prompt().replace("Answer: ", "Answer:"),
            prompt(state="", question="Which outcome applies?"),
        ]
        for bad_prompt in bad_prompts:
            with self.subTest(prompt=bad_prompt):
                with self.assertRaises(ValueError):
                    decision.parse_prompt(bad_prompt)


    def test_refuses_non_candidate_targets_and_additional_fields(self):
        with self.assertRaisesRegex(ValueError, "candidate letter"):
            decision.parse_record({"prompt": prompt(), "completion": "refund"}, "valid", 3)
        with self.assertRaisesRegex(ValueError, "only prompt and completion"):
            decision.parse_record({"prompt": prompt(), "completion": "A", "teacher": "A"}, "valid", 3)


    def test_normalized_prompt_cannot_cross_train_and_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base = prompt()
            variant = base.replace("A customer paid twice.", "Ａ CUSTOMER   PAID twice.")
            (root / "train.jsonl").write_text(json.dumps({"prompt": base, "completion": "A"}) + "\n", encoding="utf-8")
            (root / "valid.jsonl").write_text(json.dumps({"prompt": variant, "completion": "B"}) + "\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "normalized prompt"):
                decision.load_train_and_validation(root)

    def test_duplicate_json_fields_are_not_silently_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            duplicate = json.dumps({"prompt": prompt(), "completion": "A"})[:-1] + ',"completion":"B"}'
            (root / "train.jsonl").write_text(duplicate + "\n", encoding="utf-8")
            (root / "valid.jsonl").write_text(json.dumps({
                "prompt": prompt(state="A customer asks how to use the product."), "completion": "B"
            }) + "\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "duplicate JSON object fields"):
                decision.load_train_and_validation(root)


    def test_training_loader_never_opens_protected_test_examples(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            rows = {"prompt": prompt(), "completion": "A"}
            (root / "train.jsonl").write_text(json.dumps(rows) + "\n", encoding="utf-8")
            validation = {"prompt": prompt(state="A customer asks how to use the product."), "completion": "B"}
            (root / "valid.jsonl").write_text(json.dumps(validation) + "\n", encoding="utf-8")
            # Deliberately malformed protected data proves this worker loader never parses or samples it.
            holdout = root / "test.jsonl"
            holdout.write_text("this must not be opened by training\n", encoding="utf-8")
            before = holdout.read_bytes()
            train_rows, valid_rows = decision.load_train_and_validation(root)
            self.assertEqual((len(train_rows), len(valid_rows)), (1, 1))
            self.assertEqual(holdout.read_bytes(), before)

    def test_protected_evaluator_binds_exact_manifest_test_hash_and_row_count(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            content = (json.dumps({"prompt": prompt(), "completion": "A"}) + "\n").encode("utf-8")
            test_hash = hashlib.sha256(content).hexdigest()
            (root / "test.jsonl").write_bytes(content)
            manifest = {
                "format": "completions",
                "splits": {"test": {"sha256": test_hash, "rows": 1}},
            }
            manifest["manifestSHA256"] = decision_eval._manifest_digest(manifest)
            manifest_hash = manifest["manifestSHA256"]
            (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            rows, actual_hash = decision_eval._read_test_rows(root, manifest_hash, test_hash)
            self.assertEqual(actual_hash, test_hash)
            self.assertEqual(rows[0]["answer"], "A")
            with self.assertRaisesRegex(ValueError, "manifest does not match"):
                decision_eval._read_test_rows(root, "b" * 64, test_hash)
            manifest["splits"]["test"]["sha256"] = "c" * 64
            manifest["manifestSHA256"] = decision_eval._manifest_digest(manifest)
            (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "hash does not match"):
                decision_eval._read_test_rows(root, manifest["manifestSHA256"], "c" * 64)
            (root / "manifest.json").unlink()
            (root / "dataset-manifest.json").write_text(json.dumps({
                "format": "completions",
                "splits": {"test": {"sha256": test_hash, "rows": 1}},
                "manifestSHA256": decision_eval._manifest_digest({
                    "format": "completions",
                    "splits": {"test": {"sha256": test_hash, "rows": 1}},
                }),
            }), encoding="utf-8")
            staged_manifest = json.loads((root / "dataset-manifest.json").read_text(encoding="utf-8"))
            rows, actual_hash = decision_eval._read_test_rows(root, staged_manifest["manifestSHA256"], test_hash)
            self.assertEqual((len(rows), actual_hash), (1, test_hash))

    def test_frozen_evaluator_consumes_holdout_before_read_and_refuses_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            adapter = root / "adapter"
            adapter.mkdir()
            data = root / "prepared"
            data.mkdir()
            weights = b"fixture adapter weights"
            (adapter / "adapters.safetensors").write_bytes(weights)
            adapter_hash = hashlib.sha256(weights).hexdigest()
            receipt = {
                "baseModel": "local/base",
                "adapterSHA256": adapter_hash,
                "hyperparameters": {"method": "decision"},
                "decision": {
                    "objective": "orvlet-candidate-logloss-brier-v1",
                    "promptRevision": decision.PROMPT_REVISION,
                    "brierCoefficient": 0.5,
                    "baseModelLicense": {"category": "permissive", "id": "fixture", "name": "Fixture", "link": None, "summary": None, "requiresAcceptance": False},
                    "preparedManifestSHA256": "a" * 64,
                    "protectedTestSHA256": "b" * 64,
                },
            }
            (adapter / ".orvlet-adapter.json").write_text(json.dumps(receipt), encoding="utf-8")
            marker = adapter / "decision-evaluation-consumed.json"

            def fail_after_marker(*_args):
                self.assertTrue(marker.exists(), "the holdout receipt must be durable before test rows are opened")
                self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
                raise ValueError("fixture holdout read failure")

            with patch.object(decision_eval, "_read_test_rows", side_effect=fail_after_marker) as reader:
                with self.assertRaisesRegex(ValueError, "fixture holdout read failure"):
                    decision_eval.evaluate_frozen_adapter("local/base", "/unused/offline/model", str(adapter), str(data))
                marker_data = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(marker_data["status"], "consumed_failed")
                with self.assertRaises(FileExistsError):
                    decision_eval.evaluate_frozen_adapter("local/base", "/unused/offline/model", str(adapter), str(data))
                reader.assert_called_once()


    def test_decision_objective_rejects_invalid_brier_coefficient(self):
        for coefficient in [-0.1, 2.01, math.inf, math.nan]:
            with self.subTest(coefficient=coefficient):
                with self.assertRaisesRegex(ValueError, "Brier coefficient"):
                    decision.decision_loss_from_logits([0.0, 1.0], 1, coefficient)


    def test_candidate_distribution_objective_is_finite_and_rewards_labeled_candidate(self):
        good = decision.decision_loss_from_logits([3.0, 0.0, -1.0], 0, 0.5)
        bad = decision.decision_loss_from_logits([3.0, 0.0, -1.0], 2, 0.5)
        self.assertTrue(math.isfinite(good))
        self.assertLess(good, bad)


    def test_decision_metrics_report_accuracy_log_loss_brier_and_top_label_ece(self):
        result = decision.decision_metrics([[0.8, 0.2], [0.25, 0.75]], [0, 0])
        self.assertEqual(result["examples"], 2)
        self.assertEqual(result["accuracy"], 0.5)
        self.assertAlmostEqual(result["logLoss"], -(math.log(0.8) + math.log(0.25)) / 2)
        self.assertAlmostEqual(result["brier"], (0.04 + 0.5625) / 2)
        self.assertAlmostEqual(result["expectedCalibrationError"], 0.475)


    def test_decision_metrics_refuse_bad_probability_vectors(self):
        with self.assertRaisesRegex(ValueError, "sum to one"):
            decision.decision_metrics([[0.2, 0.2]], [0])
        with self.assertRaisesRegex(ValueError, "finite"):
            decision.decision_metrics([[math.nan, 0.0]], [0])


class MlxDecisionObjectiveTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import mlx.core as mx
        except ImportError as error:
            raise unittest.SkipTest(f"MLX is unavailable in this Python: {error}")
        cls.mx = mx

    def test_mlx_objective_matches_reference_and_has_finite_nonzero_gradients(self):
        mx = self.mx
        logits = mx.array([0.4, -0.3, 0.8], dtype=mx.float32)
        loss = decision.decision_loss_tensor(logits, 1, 0.5, mx)
        gradient = mx.grad(lambda values: decision.decision_loss_tensor(values, 1, 0.5, mx))(logits)
        mx.eval(loss, gradient)
        self.assertAlmostEqual(float(loss.item()), decision.decision_loss_from_logits([0.4, -0.3, 0.8], 1, 0.5), places=6)
        self.assertTrue(bool(mx.all(mx.isfinite(gradient)).item()))
        self.assertGreater(float(mx.sum(mx.abs(gradient)).item()), 0.0)


if __name__ == "__main__":
    unittest.main()
