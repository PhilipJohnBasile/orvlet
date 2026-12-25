# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Exercise the production worker's gradient-checkpointing handoff without MLX weights."""

import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


WORKER = Path(__file__).with_name("orvlet_train.py")


class GradientCheckpointingWorkerTest(unittest.TestCase):
    def run_worker(self, enabled):
        calls = []

        class FakeModel:
            def trainable_parameters(self):
                return {"adapter": [1.0]}

        class CacheDataset:
            def __init__(self, dataset):
                self.dataset = dataset

            def __len__(self):
                return len(self.dataset)

            def __getitem__(self, index):
                return self.dataset[index]

        def train_model(args, model, train_set, valid_set, callback):
            calls.append(args.grad_checkpoint)
            callback.on_train_loss_report(
                {
                    "iteration": 1,
                    "train_loss": 0.25,
                    "learning_rate": 0.0001,
                    "iterations_per_second": 2.0,
                    "tokens_per_second": 12.0,
                    "trained_tokens": 6,
                    "peak_memory": 2.5,
                }
            )

        mlx = types.ModuleType("mlx")
        mlx.__path__ = []
        mlx_core = types.ModuleType("mlx.core")
        mlx_core.get_active_memory = lambda: 2_000_000_000
        mlx_core.get_peak_memory = lambda: 3_500_000_000

        def save_safetensors(path, weights):
            Path(path).write_bytes(b"test adapter")

        mlx_core.save_safetensors = save_safetensors
        mlx_utils = types.ModuleType("mlx.utils")
        mlx_utils.tree_flatten = lambda tree: list(tree.items())

        mlx_lm = types.ModuleType("mlx_lm")
        mlx_lm.__path__ = []
        lora = types.ModuleType("mlx_lm.lora")
        lora.CONFIG_DEFAULTS = {}
        lora.train_model = train_model
        callbacks = types.ModuleType("mlx_lm.tuner.callbacks")
        callbacks.TrainingCallback = type("TrainingCallback", (), {})
        datasets = types.ModuleType("mlx_lm.tuner.datasets")
        datasets.CacheDataset = CacheDataset
        datasets.load_local_dataset = lambda path, tokenizer, args: (
            [([1, 2, 3, 4, 5, 6], {})],
            [],
            None,
        )
        mlx_utils_module = types.ModuleType("mlx_lm.utils")
        mlx_utils_module.load = lambda path, **kwargs: (FakeModel(), object())
        gradient_training = types.ModuleType("orvlet_gradient_training")

        def train_sft_with_gradient_norm(args, model, train_set, valid_set, callback, exact_state=None):
            calls.append(args.grad_checkpoint)
            callback.on_train_loss_report(
                {
                    "iteration": 1,
                    "train_loss": 0.25,
                    "learning_rate": 0.0001,
                    "iterations_per_second": 2.0,
                    "tokens_per_second": 12.0,
                    "trained_tokens": 6,
                    "peak_memory": 2.5,
                }
            )

        gradient_training.train_sft_with_gradient_norm = train_sft_with_gradient_norm
        gradient_training.train_with_gradient_norm = train_sft_with_gradient_norm
        numpy = types.ModuleType("numpy")
        numpy.random = types.SimpleNamespace(seed=lambda seed: None)

        modules = {
            "mlx": mlx,
            "mlx.core": mlx_core,
            "mlx.utils": mlx_utils,
            "mlx_lm": mlx_lm,
            "mlx_lm.lora": lora,
            "mlx_lm.tuner": types.ModuleType("mlx_lm.tuner"),
            "mlx_lm.tuner.callbacks": callbacks,
            "mlx_lm.tuner.datasets": datasets,
            "mlx_lm.utils": mlx_utils_module,
            "orvlet_gradient_training": gradient_training,
            "numpy": numpy,
        }

        with tempfile.TemporaryDirectory(prefix="orvlet-grad-checkpoint-row1227-") as directory:
            root = Path(directory)
            job_path = root / "job.json"
            job_path.write_text(
                json.dumps(
                    {
                        "modelPath": str(root / "model"),
                        "dataDirectory": str(root / "data"),
                        "adapterDirectory": str(root / "adapter"),
                        "iterations": 1,
                        "hyperparameters": {
                            "gradientCheckpointing": enabled,
                            "numLayers": 1,
                            "batchSize": 1,
                            "learningRate": 0.0001,
                            "validationBatches": 1,
                            "stepsPerEval": 1,
                            "maxSequenceLength": 8,
                            "rank": 1,
                            "scale": 1.0,
                            "dropout": 0.0,
                        },
                    }
                ),
                encoding="utf-8",
            )
            captured = io.StringIO()
            old_stdout = sys.stdout
            sys.stdout = captured
            try:
                with patch.dict(sys.modules, modules), patch.dict(os.environ, {}, clear=False):
                    spec = importlib.util.spec_from_file_location(
                        "orvlet_train_gradient_checkpointing_row1227", WORKER
                    )
                    worker = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(worker)
                    worker._stdout = captured
                    worker.Control = lambda: types.SimpleNamespace(request=None)
                    self.assertEqual(worker.train(str(job_path)), 0)
            finally:
                sys.stdout = old_stdout

            events = [json.loads(line) for line in captured.getvalue().splitlines()]
            return calls, events

    def test_worker_forwards_enabled_and_disabled_modes_and_reports_trainer_peak(self):
        for enabled in (False, True):
            with self.subTest(enabled=enabled):
                calls, events = self.run_worker(enabled)
                self.assertEqual(calls, [enabled])
                progress = next(event for event in events if event["event"] == "progress")
                completed = next(event for event in events if event["event"] == "completed")
                self.assertEqual(progress["peakMemoryBytes"], 2_500_000_000)
                self.assertEqual(completed["peakMemoryBytes"], 3_500_000_000)


if __name__ == "__main__":
    unittest.main()
