# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Row 1555: the selected adapter type and optimizer reach the real MLX module tree and its optimizer.

Uses real (tiny, randomly initialized) mlx-lm modules, so what is asserted is what the worker's
configuration does to actual parameters. No model is downloaded and nothing is trained for quality.
"""

import json
import sys
import tempfile
import types
import unittest
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "packages/desktop/native/train-worker"
sys.path.insert(0, str(WORKER))

import mlx.core as mx
import mlx.nn as nn
from mlx.utils import tree_flatten

from orvlet_gradient_training import build_optimizer
import orvlet_training_modes as modes


def tiny_llama(layers=4, dtype=None):
    from mlx_lm.models import llama

    arguments = llama.ModelArgs(
        model_type="llama", hidden_size=32, num_hidden_layers=layers, intermediate_size=64,
        num_attention_heads=4, rms_norm_eps=1e-5, vocab_size=64, num_key_value_heads=4,
    )
    mx.random.seed(5)
    model = llama.Model(arguments)
    if dtype is not None:
        model.set_dtype(dtype)
    mx.eval(model.parameters())
    return model


def arguments(**overrides):
    values = dict(
        fine_tune_type="lora", optimizer="adam", optimizer_config={}, lr_schedule=None, learning_rate=1e-3,
        num_layers=2, lora_parameters={"rank": 4, "dropout": 0.0, "scale": 20.0}, sequence_packing=False,
        resume_adapter_file=None,
    )
    values.update(overrides)
    return types.SimpleNamespace(**values)


def one_step(model, args, seed=3):
    mx.random.seed(seed)
    tokens = mx.random.randint(0, 60, (2, 12))
    optimizer = build_optimizer(args)

    def loss(m, x):
        logits = m(x[:, :-1])
        return nn.losses.cross_entropy(logits, x[:, 1:]).mean()

    value, grads = nn.value_and_grad(model, loss)(model, tokens)
    optimizer.update(model, grads)
    mx.eval(model.parameters(), optimizer.state)
    return value.item(), optimizer


class SelectionTests(unittest.TestCase):
    def test_each_method_admits_only_the_types_its_loop_trains(self):
        for method in ("sft", "dpo"):
            for kind in ("lora", "dora", "full"):
                modes.validate_selection(method, kind, "adam")
        modes.validate_selection("grpo", "lora", "muon")
        for kind in ("dora", "full"):
            with self.assertRaisesRegex(ValueError, "GRPO trains LoRA only"):
                modes.validate_selection("grpo", kind, "adam")

    def test_unknown_values_and_packed_full_are_refused(self):
        with self.assertRaisesRegex(ValueError, "Unknown adapter type"):
            modes.validate_selection("sft", "qlora", "adam")
        with self.assertRaisesRegex(ValueError, "Unknown optimizer"):
            modes.validate_selection("sft", "lora", "lion")
        with self.assertRaisesRegex(ValueError, "Sequence packing"):
            modes.validate_selection("sft", "full", "adam", sequence_packing=True)
        modes.validate_selection("sft", "dora", "adam", sequence_packing=True)


class ConfigureTests(unittest.TestCase):
    def test_lora_trains_only_adapter_tensors_of_the_last_layers(self):
        model, args = tiny_llama(), arguments()
        summary = modes.configure_trainable(args, model)
        names = [name for name, _ in tree_flatten(model.trainable_parameters())]
        self.assertTrue(all(name.endswith((".lora_a", ".lora_b")) for name in names), names)
        self.assertTrue(all(name.startswith(("model.layers.2.", "model.layers.3.")) for name in names), names)
        self.assertEqual(summary["adapterModules"], 14)  # 7 projections x 2 layers
        self.assertEqual(summary["magnitudeModules"], 0)
        self.assertEqual(summary["fineTuneType"], "lora")

    def test_dora_adds_a_magnitude_vector_per_adapted_layer(self):
        model, args = tiny_llama(), arguments(fine_tune_type="dora")
        summary = modes.configure_trainable(args, model)
        names = [name for name, _ in tree_flatten(model.trainable_parameters())]
        self.assertEqual(sum(name.endswith(".m") for name in names), 14)
        self.assertEqual(summary["magnitudeModules"], 14)
        lora = modes.configure_trainable(arguments(), tiny_llama())
        self.assertGreater(summary["trainableParameters"], lora["trainableParameters"])

    def test_full_trains_the_weights_of_the_last_layers_in_place(self):
        model, args = tiny_llama(), arguments(fine_tune_type="full")
        summary = modes.configure_trainable(args, model)
        names = [name for name, _ in tree_flatten(model.trainable_parameters())]
        self.assertTrue(all(name.startswith(("model.layers.2.", "model.layers.3.")) for name in names), names)
        self.assertFalse(any("lora" in name for name in names))
        self.assertIn("model.layers.3.mlp.down_proj.weight", names)
        self.assertEqual(summary["adapterModules"], 0)
        self.assertIsNone(args.lora_parameters)
        # Embeddings, the head and earlier blocks stay frozen.
        frozen = {name for name, _ in tree_flatten(model.parameters())} - set(names)
        self.assertIn("model.embed_tokens.weight", frozen)
        self.assertTrue(any(name.startswith("model.layers.0.") for name in frozen))

    def test_all_layers_and_oversized_layer_counts(self):
        model = tiny_llama()
        summary = modes.configure_trainable(arguments(num_layers=-1, fine_tune_type="full"), model)
        self.assertEqual(summary["trainedLayers"], 4)
        with self.assertRaisesRegex(ValueError, "only has 4 layers"):
            modes.configure_trainable(arguments(num_layers=9), tiny_llama())

    def test_quantized_base_trains_adapters_but_refuses_full(self):
        model = tiny_llama()
        nn.quantize(model, group_size=32, bits=4)
        summary = modes.configure_trainable(arguments(fine_tune_type="dora"), model)
        self.assertTrue(summary["quantizedBase"])
        quantized = tiny_llama()
        nn.quantize(quantized, group_size=32, bits=4)
        with self.assertRaisesRegex(ValueError, "Full fine-tuning needs unquantized weights"):
            modes.configure_trainable(arguments(fine_tune_type="full"), quantized)

    def test_dora_is_refused_for_mixture_of_experts_switch_layers_but_lora_is_not(self):
        from mlx_lm.models import mixtral

        def moe():
            mx.random.seed(2)
            model = mixtral.Model(mixtral.ModelArgs(
                model_type="mixtral", vocab_size=64, hidden_size=32, intermediate_size=64, num_attention_heads=4,
                num_hidden_layers=2, num_key_value_heads=4, num_local_experts=4, num_experts_per_tok=2,
            ))
            mx.eval(model.parameters())
            return model

        with self.assertRaisesRegex(ValueError, "DoRA is not supported for mixture-of-experts"):
            modes.configure_trainable(arguments(fine_tune_type="dora", num_layers=1), moe())
        summary = modes.configure_trainable(arguments(fine_tune_type="lora", num_layers=1), moe())
        self.assertGreater(summary["trainableParameters"], 0)

    def test_the_mode_reaches_the_reporter(self):
        seen = []
        modes.set_mode_reporter(seen.append)
        try:
            modes.configure_trainable(arguments(fine_tune_type="dora", optimizer="muon"), tiny_llama())
        finally:
            modes.set_mode_reporter(None)
        self.assertEqual([(s["fineTuneType"], s["optimizer"]) for s in seen], [("dora", "muon")])


class OptimizerTests(unittest.TestCase):
    def test_every_admitted_optimizer_builds_its_mlx_class_and_updates_the_model(self):
        expected = {"adam": "Adam", "adamw": "AdamW", "sgd": "SGD", "adafactor": "Adafactor", "muon": "Muon"}
        results = {}
        for name, class_name in expected.items():
            model, args = tiny_llama(), arguments(optimizer=name, fine_tune_type="full")
            modes.configure_trainable(args, model)
            before = {k: v for k, v in tree_flatten(model.trainable_parameters())}
            loss, optimizer = one_step(model, args)
            self.assertEqual(type(optimizer).__name__, class_name)
            after = {k: v for k, v in tree_flatten(model.trainable_parameters())}
            self.assertTrue(any(not mx.array_equal(before[k], after[k]) for k in before), name)
            results[name] = after
        # Different optimizers give different updates from the same weights and batch.
        names = list(results)
        for index, first in enumerate(names):
            for second in names[index + 1:]:
                key = "model.layers.3.mlp.down_proj.weight"
                self.assertFalse(mx.array_equal(results[first][key], results[second][key]), (first, second))

    def test_optimizer_state_size_follows_the_estimator_tensor_counts(self):
        # specs/train-training-modes-row1555.md: Adam/AdamW two moments, Muon and SGD one buffer.
        sizes = {}
        for name in ("adam", "adamw", "sgd", "adafactor", "muon"):
            model, args = tiny_llama(), arguments(optimizer=name, fine_tune_type="full")
            modes.configure_trainable(args, model)
            _, optimizer = one_step(model, args)
            trainable = sum(v.size for _, v in tree_flatten(model.trainable_parameters()))
            state = sum(v.size for _, v in tree_flatten(optimizer.state) if v.size > 1)
            sizes[name] = state / trainable
        self.assertAlmostEqual(sizes["adam"], 2.0, places=2)
        self.assertAlmostEqual(sizes["adamw"], 2.0, places=2)
        self.assertLess(sizes["adafactor"], 0.2)
        self.assertAlmostEqual(sizes["sgd"], 1.0, places=2)  # mlx keeps a buffer even at momentum 0
        self.assertAlmostEqual(sizes["muon"], 1.0, places=2)


class Float16Tests(unittest.TestCase):
    def test_float16_full_training_uses_float32_masters_and_saves_float16(self):
        model, args = tiny_llama(dtype=mx.float16), arguments(fine_tune_type="full", optimizer="adam")
        summary = modes.configure_trainable(args, model)
        self.assertTrue(summary["float32MasterWeights"])
        dtypes = {v.dtype for _, v in tree_flatten(model.trainable_parameters())}
        self.assertEqual(dtypes, {mx.float32})
        for step in range(3):
            loss, _ = one_step(model, args, seed=3)
            self.assertTrue(loss == loss, "loss became NaN")  # NaN != NaN
        weights = modes.restore_saved_dtypes(dict(tree_flatten(model.trainable_parameters())))
        self.assertEqual({v.dtype for v in weights.values()}, {mx.float16})

    def test_bfloat16_is_left_alone(self):
        model = tiny_llama(dtype=mx.bfloat16)
        summary = modes.configure_trainable(arguments(fine_tune_type="full"), model)
        self.assertFalse(summary["float32MasterWeights"])
        self.assertEqual({v.dtype for _, v in tree_flatten(model.trainable_parameters())}, {mx.bfloat16})

    def test_resume_keeps_the_float32_masters(self):
        source = tiny_llama(dtype=mx.float16)
        modes.configure_trainable(arguments(fine_tune_type="full"), source)
        saved = modes.restore_saved_dtypes(dict(tree_flatten(source.trainable_parameters())))
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory, "adapters.safetensors"))
            mx.save_safetensors(path, saved)
            resumed = tiny_llama(dtype=mx.float16)
            summary = modes.configure_trainable(arguments(fine_tune_type="full", resume_adapter_file=path), resumed)
        self.assertTrue(summary["float32MasterWeights"])
        self.assertEqual({v.dtype for _, v in tree_flatten(resumed.trainable_parameters())}, {mx.float32})


class ResumeAndLayerCountTests(unittest.TestCase):
    """Repair round: a mismatched resume file and numLayers 0 are refused, not loaded or widened silently."""

    def saved(self, kind, directory):
        model = tiny_llama()
        modes.configure_trainable(arguments(fine_tune_type=kind), model)
        path = str(Path(directory, "%s.safetensors" % kind))
        mx.save_safetensors(path, modes.restore_saved_dtypes(dict(tree_flatten(model.trainable_parameters()))))
        return path

    def test_resume_file_type_is_detected(self):
        with tempfile.TemporaryDirectory() as directory:
            for kind in ("lora", "dora", "full"):
                self.assertEqual(modes.resume_file_type(self.saved(kind, directory)), kind)

    def test_every_mismatched_resume_pair_is_refused_and_matching_pairs_load(self):
        with tempfile.TemporaryDirectory() as directory:
            files = {kind: self.saved(kind, directory) for kind in ("lora", "dora", "full")}
            for held, path in files.items():
                for selected in ("lora", "dora", "full"):
                    model = tiny_llama()
                    args = arguments(fine_tune_type=selected, resume_adapter_file=path)
                    if held == selected:
                        self.assertEqual(modes.configure_trainable(args, model)["fineTuneType"], selected)
                    else:
                        with self.assertRaisesRegex(ValueError, "checkpoint to resume holds"):
                            modes.configure_trainable(args, model)
                        # Refused before the model was frozen or changed.
                        self.assertFalse(any(hasattr(m, "lora_a") for _, m in model.named_modules()))

    def test_empty_unrelated_and_partial_full_checkpoints_are_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            empty = str(Path(directory, "empty.safetensors"))
            mx.save_safetensors(empty, {})
            unrelated = str(Path(directory, "unrelated.safetensors"))
            mx.save_safetensors(unrelated, {"not.a.weight": mx.zeros((3,))})
            donor = tiny_llama()
            modes.configure_trainable(arguments(fine_tune_type="full", num_layers=1), donor)
            fewer = str(Path(directory, "one-layer.safetensors"))
            mx.save_safetensors(fewer, dict(tree_flatten(donor.trainable_parameters())))
            wrong_shape = dict(tree_flatten(donor.trainable_parameters()))
            first = next(iter(wrong_shape))
            wrong_shape[first] = mx.zeros((1,))
            shaped = str(Path(directory, "shape.safetensors"))
            mx.save_safetensors(shaped, wrong_shape)
            for kind in ("lora", "dora", "full"):
                with self.assertRaisesRegex(ValueError, "holds no tensors"):
                    modes.configure_trainable(arguments(fine_tune_type=kind, resume_adapter_file=empty), tiny_llama())
            for path in (unrelated, shaped):
                with self.assertRaisesRegex(ValueError, "does not match this model"):
                    modes.configure_trainable(
                        arguments(fine_tune_type="full", resume_adapter_file=path, num_layers=1), tiny_llama()
                    )
            with self.assertRaisesRegex(ValueError, "holds 9 of the 18"):
                modes.configure_trainable(arguments(fine_tune_type="full", num_layers=2, resume_adapter_file=fewer), tiny_llama())
            self.assertEqual(
                modes.configure_trainable(
                    arguments(fine_tune_type="full", num_layers=1, resume_adapter_file=fewer), tiny_llama()
                )["fineTuneType"],
                "full",
            )

    def test_packing_with_full_is_refused_for_every_method(self):
        for method in ("sft", "dpo", "grpo"):
            with self.assertRaises(ValueError):
                modes.validate_selection(method, "full", "adam", sequence_packing=True)
        modes.validate_selection("dpo", "dora", "adam", sequence_packing=True)

    def test_zero_and_below_minus_one_layers_are_refused_for_every_type(self):
        for kind in ("lora", "dora", "full"):
            for count in (0, -2):
                model = tiny_llama()
                with self.assertRaisesRegex(ValueError, "Train at least one layer"):
                    modes.configure_trainable(arguments(fine_tune_type=kind, num_layers=count), model)
        with self.assertRaisesRegex(ValueError, "Train at least one layer"):
            modes.validate_selection("sft", "full", "adam", num_layers=0)
        modes.validate_selection("sft", "full", "adam", num_layers=-1)

    def test_minus_one_trains_every_layer_and_a_count_trains_the_last_blocks(self):
        model = tiny_llama(layers=4)
        self.assertEqual(modes.configure_trainable(arguments(fine_tune_type="full", num_layers=-1), model)["trainedLayers"], 4)
        model = tiny_llama(layers=4)
        self.assertEqual(modes.configure_trainable(arguments(fine_tune_type="full", num_layers=1), model)["trainedLayers"], 1)


if __name__ == "__main__":
    unittest.main()
