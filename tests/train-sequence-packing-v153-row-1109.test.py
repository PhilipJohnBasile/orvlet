# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Focused sequence-packing behavior checks; no model or package download."""

import importlib.util
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

import numpy as np

WORKER = Path(__file__).resolve().parents[1] / "packages/desktop/native/train-worker"
sys.path.insert(0, str(WORKER))
spec = importlib.util.spec_from_file_location("orvlet_sequence_packing", WORKER / "orvlet_sequence_packing.py")
packing = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = packing
spec.loader.exec_module(packing)


class PackingTests(unittest.TestCase):
    def test_best_fit_preserves_every_example_and_never_crosses_the_context_limit(self):
        examples = [([10, 11, 12], 2), ([20, 21], 0), ([30, 31, 32, 33, 34], 1), ([40, 41], 1)]

        packed = packing.pack_examples(examples, max_sequence_length=6, minimum_packs=2)

        self.assertEqual(sorted(index for row in packed for index in row.example_indices), [0, 1, 2, 3])
        self.assertTrue(all(row.length <= 6 for row in packed))
        self.assertTrue(all(len(row.example_indices) == len(row.samples) for row in packed))

        for row in packed:
            for example_index, sample, prompt_offset in row.samples:
                original, original_offset = examples[example_index]
                self.assertEqual(list(sample), original)
                self.assertEqual(prompt_offset, original_offset)

    def test_truncation_and_prompt_mask_are_applied_before_pack_placement(self):
        packed = packing.pack_examples([([1, 2, 3, 4, 5, 6], 2)], 4)

        self.assertEqual(list(packed[0].samples[0][1]), [1, 2, 3, 4])
        self.assertEqual(packed[0].samples[0][2], 2)

    def test_block_mask_is_causal_and_never_connects_distinct_examples(self):
        mask = packing.block_causal_attention_mask([[0, 0, 1, 1, 1]])

        self.assertEqual(mask.shape, (1, 1, 5, 5))
        self.assertTrue(mask[0, 0, 1, 0])
        self.assertFalse(mask[0, 0, 0, 1], "future tokens are not visible")
        self.assertTrue(mask[0, 0, 4, 2])
        self.assertFalse(mask[0, 0, 2, 1], "the next sample cannot attend to the prior sample")
        self.assertTrue(mask[0, 0, 2, 2])

    def test_attention_window_is_intersected_with_sample_boundaries(self):
        mask = packing.block_causal_attention_mask([[0, 0, 0, 1, 1]], window_size=2)

        self.assertTrue(mask[0, 0, 2, 1])
        self.assertFalse(mask[0, 0, 2, 0])
        self.assertFalse(mask[0, 0, 3, 2])

    def test_invalid_and_untrainable_rows_are_refused(self):
        with self.assertRaisesRegex(ValueError, "fewer than two tokens"):
            packing.pack_examples([([1], 0)], 8)
        with self.assertRaisesRegex(ValueError, "no trainable target tokens"):
            packing.pack_examples([([1, 2], 2)], 8)
        with self.assertRaisesRegex(ValueError, "fewer than the packed batch size"):
            packing.pack_examples([([1, 2], 0)], 8, minimum_packs=2)


class AttentionHookTests(unittest.TestCase):
    def setUp(self):
        self.module = types.ModuleType("mlx_lm.models.llama")
        self.module.create_attention_mask = lambda *_args, **_kwargs: "stock causal mask"
        self.rope_type = type("RoPE", (), {"__module__": self.module.__name__})
        self.rope = self.rope_type()
        self.model_type = type("ToyModel", (), {"__module__": self.module.__name__})
        self.model = self.model_type()
        self.model.named_modules = lambda: [("", self.model), ("layers.0.rope", self.rope)]

    def test_temporary_mask_is_used_only_in_scope_and_original_is_restored(self):
        expected = types.SimpleNamespace(shape=(1, 1, 3, 3))
        hidden = types.SimpleNamespace(shape=(1, 3, 8))
        original = self.module.create_attention_mask

        with patch.dict(sys.modules, {self.module.__name__: self.module}):
            with packing.packed_attention_support(self.model):
                patched = self.module.create_attention_mask
                self.assertIsNot(patched, original)
                self.assertEqual(patched(hidden, None), "stock causal mask")
                with packing.use_packed_attention_mask(expected):
                    self.assertIs(patched(hidden, None), expected)
                    with self.assertRaisesRegex(ValueError, "cached attention"):
                        patched(hidden, object())
                self.assertEqual(patched(hidden, None), "stock causal mask")
            self.assertIs(self.module.create_attention_mask, original)

    def test_mask_context_is_cleared_after_an_exception(self):
        with self.assertRaisesRegex(RuntimeError, "sentinel"):
            with packing.use_packed_attention_mask("temporary"):
                raise RuntimeError("sentinel")
        self.assertIsNone(packing._ACTIVE_ATTENTION_MASK.get())

    def test_models_outside_the_verified_dense_attention_allowlist_are_refused(self):
        hybrid_type = type("Model", (), {"__module__": "mlx_lm.models.qwen3_5", "model_type": "qwen3_5"})
        delta_type = type("GatedDeltaNet", (), {"__module__": "mlx_lm.models.qwen3_5"})
        hybrid = hybrid_type()
        hybrid.named_modules = lambda: [("", hybrid), ("layers.0.linear_attn", delta_type()), ("layers.3.rope", self.rope)]
        with self.assertRaisesRegex(ValueError, "not supported for the qwen3_5 architecture.*train this model unpacked"):
            with packing.packed_attention_support(hybrid):
                pass

        # An allowlisted wrapper that contains a component from another implementation is also refused.
        mixer_type = type("MambaMixer", (), {"__module__": "mlx_lm.models.mamba"})
        self.model.named_modules = lambda: [("", self.model), ("layers.0.rope", self.rope), ("layers.1.mixer", mixer_type())]
        with patch.dict(sys.modules, {self.module.__name__: self.module}):
            with self.assertRaisesRegex(ValueError, "not supported"):
                with packing.packed_attention_support(self.model):
                    pass

    def test_models_without_rotary_attention_are_refused(self):
        class AbsolutePositionModel:
            def named_modules(self):
                return [("position_embedding", object())]

        AbsolutePositionModel.__module__ = "mlx_lm.models.llama"

        with self.assertRaisesRegex(ValueError, "rotary position embeddings"):
            with packing.packed_attention_support(AbsolutePositionModel()):
                pass

    def test_sft_setup_uses_the_public_trainer_and_packed_extension_points(self):
        seen = {}

        def train(**kwargs):
            seen.update(kwargs)
            return "trained"

        class FakeTrainingArgs:
            def __init__(self, **kwargs):
                self.__dict__.update(kwargs)

        def linear_to_lora_layers(model, layers, parameters, use_dora):
            seen["lora_layers"] = (model, layers, parameters, use_dora)

        core = types.ModuleType("mlx.core")
        core.random = types.SimpleNamespace(seed=lambda _seed: None)
        optimizers = types.ModuleType("mlx.optimizers")
        for name in ("Adam", "AdamW", "Muon", "SGD", "Adafactor"):
            setattr(optimizers, name, lambda _name=name.lower(), **kwargs: (_name, kwargs))
        mlx = types.ModuleType("mlx")
        mlx.__path__ = []
        mlx.core = core
        mlx.optimizers = optimizers
        tuner = types.ModuleType("mlx_lm.tuner")
        tuner.__path__ = []
        datasets = types.ModuleType("mlx_lm.tuner.datasets")
        datasets.CacheDataset = lambda value: value
        trainer = types.ModuleType("mlx_lm.tuner.trainer")
        trainer.TrainingArgs = FakeTrainingArgs
        trainer.train = train
        utils = types.ModuleType("mlx_lm.tuner.utils")
        utils.linear_to_lora_layers = linear_to_lora_layers
        utils.build_schedule = lambda schedule: ("schedule", schedule)
        mlx_lm = types.ModuleType("mlx_lm")
        mlx_lm.__path__ = []
        modules = {
            "mlx": mlx,
            "mlx.core": core,
            "mlx.optimizers": optimizers,
            "mlx_lm": mlx_lm,
            "mlx_lm.tuner": tuner,
            "mlx_lm.tuner.datasets": datasets,
            "mlx_lm.tuner.trainer": trainer,
            "mlx_lm.tuner.utils": utils,
            self.module.__name__: self.module,
        }
        self.model.freeze = lambda: None
        self.model.layers = [object()]
        args = types.SimpleNamespace(
            seed=4,
            num_layers=1,
            fine_tune_type="lora",
            lora_parameters={"rank": 2},
            resume_adapter_file=None,
            adapter_path="",
            batch_size=2,
            iters=3,
            val_batches=4,
            steps_per_report=1,
            steps_per_eval=2,
            save_every=1_000_000_000,
            max_seq_length=64,
            grad_checkpoint=False,
            grad_accumulation_steps=1,
            learning_rate=1e-4,
            optimizer="AdamW",
            optimizer_config={"adamw": {"weight_decay": 0.1}},
            lr_schedule=None,
            clear_cache_threshold=0,
        )
        with tempfile.TemporaryDirectory() as directory:
            args.adapter_path = directory
            import orvlet_training_modes as modes

            # The layout inspection and parameter count need a real MLX module tree; this test checks the
            # wiring, and tests/orvlet-training-modes-row1555.test.py covers them against real modules.
            with patch.dict(sys.modules, modules), patch.object(
                modes, "inspect_layers", return_value={"quantized": [], "switch": []}
            ), patch.object(
                modes,
                "count_trainable",
                return_value={"trainableParameters": 1, "trainableTensors": 1, "trainableBytes": 4, "totalParameters": 2, "adapterModules": 1, "magnitudeModules": 0},
            ), patch.object(modes, "_has_quantized", return_value=False):
                result = packing.train_sft_with_packing(args, self.model, [], [], "callback")
            config = Path(directory, "adapter_config.json").read_text(encoding="utf-8")

        self.assertEqual(result, "trained")
        self.assertIs(seen["loss"], packing.packed_sft_loss)
        self.assertIs(seen["iterate_batches"], packing.iterate_packed_batches)
        self.assertEqual(seen["lora_layers"], (self.model, 1, {"rank": 2}, False))
        self.assertEqual(seen["training_callback"], "callback")
        self.assertIn('"max_seq_length": 64', config)
        # The job's optimizer, its settings and the allocator-cache threshold are honored, as on the stock route.
        self.assertEqual(seen["optimizer"], ("adamw", {"learning_rate": 1e-4, "weight_decay": 0.1}))
        self.assertEqual(seen["args"].clear_cache_threshold, 0)


class BatchIteratorTests(unittest.TestCase):
    def test_batches_include_every_pack_and_keep_padding_out_of_labels(self):
        fake_core = types.SimpleNamespace(array=np.asarray)
        fake_mlx = types.ModuleType("mlx")
        fake_mlx.core = fake_core
        with patch.dict(sys.modules, {"mlx": fake_mlx, "mlx.core": fake_core}):
            tokens, attention, targets = next(packing.iterate_packed_batches(
                [([1, 2, 3], 2), ([4, 5, 6], 0), ([7, 8, 9], 1), ([10, 11, 12], 0)],
                batch_size=2,
                max_seq_length=8,
                loop=False,
            ))

        self.assertEqual(tokens.shape, (2, 8))
        self.assertEqual(attention.shape, (2, 1, 7, 7))
        self.assertEqual(targets.shape, (2, 7))
        self.assertTrue(np.all(attention.diagonal(axis1=-2, axis2=-1)))
        for row_index in range(tokens.shape[0]):
            for query in range(1, attention.shape[-1]):
                if not attention[row_index, 0, query, query - 1]:
                    self.assertFalse(targets[row_index, query - 1], "the first token of a packed segment is not scored")
        self.assertFalse(np.any(targets[:, 5:]), "padding positions never enter the loss")
        self.assertEqual(int(targets.sum()), 7)

    def test_attention_mask_memory_is_bounded_before_allocation(self):
        fake_core = types.SimpleNamespace(array=np.asarray)
        fake_mlx = types.ModuleType("mlx")
        fake_mlx.core = fake_core
        examples = [([index] * 9_000, 0) for index in range(4)]
        with patch.dict(sys.modules, {"mlx": fake_mlx, "mlx.core": fake_core}):
            with self.assertRaisesRegex(ValueError, "256 MiB memory limit"):
                next(packing.iterate_packed_batches(
                    examples,
                    batch_size=4,
                    max_seq_length=16_384,
                    loop=False,
                ))


if __name__ == "__main__":
    unittest.main()
