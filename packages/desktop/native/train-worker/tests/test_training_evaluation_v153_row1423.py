# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Pure input and privacy checks for artifact-bound held-out evaluation."""

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orvlet_training_evaluation_v153_row1423 as evaluation  # noqa: E402
from orvlet_training_evaluation_v153_row1423 import read_evaluation_rows, _write_validation_file  # noqa: E402


class TrainingEvaluationInputTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.split = self.root / "test.jsonl"
        self.content = b'{"prompt":"a","completion":"b"}\n{"prompt":"c","completion":"d"}\n'
        self.split.write_bytes(self.content)
        self.digest = hashlib.sha256(self.content).hexdigest()

    def tearDown(self):
        self.temporary.cleanup()

    def test_reads_only_the_fixed_prefix_and_returns_full_split_hash(self):
        digest, rows = read_evaluation_rows(self.split, self.digest, 1)
        self.assertEqual(digest, self.digest)
        self.assertEqual(rows, ['{"prompt":"a","completion":"b"}'])

    def test_refuses_changed_split_and_non_object_rows(self):
        self.split.write_text('{"prompt":"changed"}\n', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "changed"):
            read_evaluation_rows(self.split, self.digest, 1)

        self.split.write_text('[1,2]\n', encoding="utf-8")
        digest = hashlib.sha256(self.split.read_bytes()).hexdigest()
        with self.assertRaisesRegex(ValueError, "JSON object"):
            read_evaluation_rows(self.split, digest, 1)

    def test_rejects_symlink_and_empty_split(self):
        linked = self.root / "linked.jsonl"
        linked.symlink_to(self.split)
        with self.assertRaisesRegex(ValueError, "regular file"):
            read_evaluation_rows(linked, self.digest, 1)

        self.split.write_bytes(b"\n")
        digest = hashlib.sha256(self.split.read_bytes()).hexdigest()
        with self.assertRaisesRegex(ValueError, "empty"):
            read_evaluation_rows(self.split, digest, 1)

    def test_temporary_validation_copy_is_private_and_contains_only_selected_rows(self):
        directory = _write_validation_file(['{"text":"held out"}'], self.root)
        try:
            copied = directory / "valid.jsonl"
            self.assertEqual(copied.read_text(encoding="utf-8"), '{"text":"held out"}\n')
            self.assertEqual(copied.stat().st_mode & 0o777, 0o600)
            self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        finally:
            (directory / "valid.jsonl").unlink()
            directory.rmdir()

    def test_returns_three_bounded_artifact_measurements_without_copying_rows_to_the_report(self):
        config_path = self.root / "evaluation.json"
        result_path = self.root / "result.json"
        config_path.write_text(
            json.dumps(
                {
                    "splitPath": str(self.split),
                    "splitSHA256": self.digest,
                    "maxExamples": 1,
                    "resultPath": str(result_path),
                    "baseModelPath": str(self.root / "base"),
                    "adapterDirectory": str(self.root / "adapter"),
                    "fusedModelPath": str(self.root / "fused"),
                    "hyperparameters": {"method": "sft", "maxSequenceLength": 64, "maskPrompt": False},
                }
            ),
            encoding="utf-8",
        )
        with patch.object(evaluation, "_model_value", side_effect=[2.5, 2.1, 2.0]) as measure:
            result = evaluation.evaluate_training_artifacts(config_path)
        self.assertEqual(measure.call_count, 3)
        self.assertEqual(
            [call.args[0] for call in measure.call_args_list],
            [str(self.root / "base"), str(self.root / "base"), str(self.root / "fused")],
        )
        self.assertEqual([call.args[1] for call in measure.call_args_list], [None, str(self.root / "adapter"), None])
        self.assertEqual(result["evaluatedExamples"], 1)
        self.assertEqual(result["measurements"]["baseModel"], {"status": "measured", "value": 2.5})
        self.assertEqual(result["measurements"]["trainedAdapter"], {"status": "measured", "value": 2.1})
        self.assertEqual(result["measurements"]["reloadedFusedModel"], {"status": "measured", "value": 2.0})
        saved = result_path.read_text(encoding="utf-8")
        self.assertEqual(result_path.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("secret answer", saved)

    def test_sft_measurement_batches_cached_tokenized_rows(self):
        import types

        class RawDataset:
            """mlx-lm's raw dataset: indexing returns unprocessed rows, not (tokens, offset)."""

            def __len__(self):
                return 1

            def __getitem__(self, index):
                return {"messages": []}

        class CacheDataset:
            def __init__(self, dataset):
                self.dataset = dataset

            def __len__(self):
                return len(self.dataset)

        seen = {}

        def fake_evaluate(model, dataset, **kwargs):
            seen["dataset"] = dataset
            return 1.5

        lora = types.ModuleType("mlx_lm.lora")
        lora.CONFIG_DEFAULTS = {}
        datasets = types.ModuleType("mlx_lm.tuner.datasets")
        datasets.CacheDataset = CacheDataset
        datasets.load_local_dataset = lambda path, tokenizer, args: ([], RawDataset(), [])
        trainer = types.ModuleType("mlx_lm.tuner.trainer")
        trainer.evaluate = fake_evaluate
        model = types.SimpleNamespace(eval=lambda: None)
        package = types.ModuleType("mlx_lm")
        package.__path__ = []
        tuner = types.ModuleType("mlx_lm.tuner")
        tuner.__path__ = []
        modules = {"mlx_lm": package, "mlx_lm.tuner": tuner, "mlx_lm.lora": lora, "mlx_lm.tuner.datasets": datasets, "mlx_lm.tuner.trainer": trainer}
        with patch.dict(sys.modules, modules), patch.object(evaluation, "_load_model", return_value=(model, object())):
            value = evaluation._model_value("base", None, self.root, "sft", {"maxSequenceLength": 64}, 1)
        self.assertEqual(value, 1.5)
        self.assertIsInstance(seen["dataset"], CacheDataset, "mlx-lm's evaluate needs tokenized (cached) rows")

    def test_grpo_measurement_scores_the_held_out_validation_rows(self):
        import types
        import orvlet_grpo

        held_out = [([1, 2, 3], "answer one"), ([4, 5], "answer two")]
        seen = {}

        def fake_prepare(directory, tokenizer, max_length):
            # The evaluation directory only holds valid.jsonl, so the train split is empty.
            return [], held_out, [], [3, 2]

        def fake_evaluate(model, tokenizer, rows, group_size, max_length, temperature, seed, eos, limit):
            seen.update(rows=rows, group_size=group_size, temperature=temperature, seed=seed, limit=limit)
            return 0.25

        core = types.ModuleType("mlx.core")
        core.clear_cache = lambda: None
        mlx = types.ModuleType("mlx")
        mlx.__path__ = []
        mlx.core = core
        model = types.SimpleNamespace(eval=lambda: None)
        tokenizer = types.SimpleNamespace(eos_token_id=7)
        hyperparameters = {"maxSequenceLength": 64, "grpoGroupSize": 4, "grpoTemperature": 0.7, "seed": 3}
        with patch.dict(sys.modules, {"mlx": mlx, "mlx.core": core}), patch.object(
            orvlet_grpo, "prepare_dataset", side_effect=fake_prepare
        ), patch.object(orvlet_grpo, "_evaluate", side_effect=fake_evaluate), patch.object(
            evaluation, "_load_model", return_value=(model, tokenizer)
        ):
            value = evaluation._model_value("base", None, self.root, "grpo", hyperparameters, 5)
        self.assertEqual(value, 0.25)
        self.assertEqual(seen["rows"], held_out, "GRPO must score the held-out rows, not the empty train split")
        self.assertEqual((seen["group_size"], seen["temperature"], seen["seed"], seen["limit"]), (4, 0.7, 3 + 0x5F3759DF, 2))

    def test_worker_evaluate_subcommand_runs_offline_and_reports_failures_as_errors(self):
        import os
        import orvlet_train

        events = []
        with patch.object(orvlet_train, "emit", side_effect=lambda event, **fields: events.append((event, fields))), patch.object(
            evaluation, "evaluate_training_artifacts", return_value={}
        ) as run, patch.dict(os.environ, {}, clear=False):
            self.assertEqual(orvlet_train.main(["evaluate", "config.json"]), 0)
            self.assertEqual(os.environ.get("HF_HUB_OFFLINE"), "1")
        run.assert_called_once_with("config.json")
        self.assertEqual([event for event, _ in events], ["started", "completed"])

        events.clear()
        with patch.object(orvlet_train, "emit", side_effect=lambda event, **fields: events.append((event, fields))), patch.object(
            evaluation, "evaluate_training_artifacts", side_effect=ValueError("split changed")
        ):
            self.assertEqual(orvlet_train.main(["evaluate", "config.json"]), 1)
        self.assertEqual(events[-1][0], "error")


if __name__ == "__main__":
    unittest.main()
