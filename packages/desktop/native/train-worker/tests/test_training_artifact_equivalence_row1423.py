# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Greedy output comparison and loadable-architecture probe for row 1423 (no MLX needed)."""

import hashlib
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orvlet_train  # noqa: E402
import orvlet_training_evaluation_v153_row1423 as evaluation  # noqa: E402


class Tokenizer:
    eos_token_id = 9
    eos_token_ids = {9}

    def __init__(self):
        self.templated = []

    def apply_chat_template(self, messages, tokenize=True, add_generation_prompt=True):
        self.templated.append((messages, add_generation_prompt))
        return [100 + len(messages)]

    def encode(self, text):
        return list(range(len(text.split())))


class EquivalencePromptTests(unittest.TestCase):
    def test_chat_rows_use_every_message_before_the_last_assistant_turn(self):
        tokenizer = Tokenizer()
        row = {
            "messages": [
                {"role": "system", "content": "s"},
                {"role": "user", "content": "q"},
                {"role": "assistant", "content": "a"},
                {"role": "user", "content": "q2"},
                {"role": "assistant", "content": "answer"},
            ]
        }
        self.assertEqual(evaluation.equivalence_prompt(row, tokenizer), [104])
        self.assertEqual(tokenizer.templated[-1], (row["messages"][:4], True))

    def test_chat_row_starting_with_assistant_has_no_prompt(self):
        with self.assertRaisesRegex(ValueError, "no message before"):
            evaluation.equivalence_prompt({"messages": [{"role": "assistant", "content": "a"}]}, Tokenizer())

    def test_prompt_rows_are_a_user_turn_and_text_rows_use_the_first_half(self):
        tokenizer = Tokenizer()
        self.assertEqual(evaluation.equivalence_prompt({"prompt": "p", "chosen": "a", "rejected": "b"}, tokenizer), [101])
        self.assertEqual(tokenizer.templated[-1], ([{"role": "user", "content": "p"}], True))
        self.assertEqual(evaluation.equivalence_prompt({"text": "one two three four five six"}, tokenizer), [0, 1, 2])
        with self.assertRaisesRegex(ValueError, "too short"):
            evaluation.equivalence_prompt({"text": "one"}, tokenizer)
        with self.assertRaisesRegex(ValueError, "no prompt"):
            evaluation.equivalence_prompt({"completion": "x"}, tokenizer)


class GreedyOutputTests(unittest.TestCase):
    def test_greedy_outputs_use_the_default_argmax_sampler_and_stop_at_end_of_sequence(self):
        calls = []

        def generate_step(prompt, model, *, max_tokens, **kwargs):
            calls.append((prompt, max_tokens, kwargs))
            for token in (5, 6, 9, 7):
                yield token, None

        core = types.ModuleType("mlx.core")
        core.array = lambda value: tuple(value)
        core.clear_cache = lambda: None
        mlx = types.ModuleType("mlx")
        mlx.__path__ = []
        mlx.core = core
        generate = types.ModuleType("mlx_lm.generate")
        generate.generate_step = generate_step
        package = types.ModuleType("mlx_lm")
        package.__path__ = []
        model = types.SimpleNamespace(eval=lambda: None)
        with patch.dict(sys.modules, {"mlx": mlx, "mlx.core": core, "mlx_lm": package, "mlx_lm.generate": generate}):
            outputs = evaluation.greedy_outputs(model, Tokenizer(), [[1, 2], [3]])
        self.assertEqual(outputs, [[5, 6], [5, 6]])
        self.assertEqual([call[1] for call in calls], [32, 32])
        self.assertEqual([call[2] for call in calls], [{}, {}], "no sampler or temperature: mlx-lm's argmax default")


class EvaluateGreedyResultTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.split = self.root / "valid.jsonl"
        lines = [json.dumps({"prompt": f"p{index}", "completion": "secret answer"}) for index in range(6)]
        self.split.write_text("\n".join(lines) + "\n", encoding="utf-8")
        self.config = self.root / "evaluation.json"
        self.result = self.root / "result.json"
        self.config.write_text(
            json.dumps(
                {
                    "splitPath": str(self.split),
                    "splitSHA256": hashlib.sha256(self.split.read_bytes()).hexdigest(),
                    "maxExamples": 6,
                    "resultPath": str(self.result),
                    "baseModelPath": str(self.root / "base"),
                    "adapterDirectory": str(self.root / "adapter"),
                    "fusedModelPath": str(self.root / "fused"),
                    "hyperparameters": {"method": "sft", "maxSequenceLength": 64},
                }
            ),
            encoding="utf-8",
        )

    def tearDown(self):
        self.temporary.cleanup()

    def test_adapter_and_fused_outputs_are_returned_as_token_ids_for_the_first_four_rows(self):
        recorded = []

        def model_value(model_path, adapter, directory, method, hyperparameters, count, references=None, after_load=None, loader=None):
            recorded.append(after_load is not None)
            if after_load:
                after_load(object(), Tokenizer())
            return 1.0

        produced = {}

        def outputs(model, tokenizer, prompts, max_new_tokens=32):
            produced.setdefault("prompts", []).append(prompts)
            return [[len(produced["prompts"]), index] for index in range(len(prompts))]

        with patch.object(evaluation, "_model_value", side_effect=model_value), patch.object(evaluation, "greedy_outputs", side_effect=outputs):
            result = evaluation.evaluate_training_artifacts(self.config)
        self.assertEqual(recorded, [False, True, True], "the base model is measured but not compared")
        self.assertEqual(produced["prompts"], [[[101]] * 4, [[101]] * 4])
        self.assertEqual(
            result["greedyOutputs"],
            {"status": "measured", "maxNewTokens": 32, "trainedAdapter": [[1, 0], [1, 1], [1, 2], [1, 3]], "reloadedFusedModel": [[2, 0], [2, 1], [2, 2], [2, 3]]},
        )
        self.assertNotIn("secret answer", self.result.read_text(encoding="utf-8"))

    def test_a_failed_reload_leaves_an_explicit_missing_comparison(self):
        def model_value(model_path, adapter, directory, method, hyperparameters, count, references=None, after_load=None, loader=None):
            if model_path.endswith("fused"):
                raise RuntimeError("cannot load")
            if after_load:
                after_load(object(), Tokenizer())
            return 1.0

        with patch.object(evaluation, "_model_value", side_effect=model_value), patch.object(evaluation, "greedy_outputs", return_value=[[1]] * 4):
            result = evaluation.evaluate_training_artifacts(self.config)
        self.assertEqual(result["greedyOutputs"]["status"], "missing")
        self.assertEqual(result["measurements"]["reloadedFusedModel"]["status"], "missing")


class ArchitectureProbeTests(unittest.TestCase):
    def test_lists_model_modules_and_remapped_types_without_importing_mlx_lm(self):
        with tempfile.TemporaryDirectory() as temporary:
            package = Path(temporary) / "mlx_lm"
            (package / "models").mkdir(parents=True)
            (package / "__init__.py").write_text("raise RuntimeError('mlx_lm must not be imported by the probe')\n")
            for name in ("qwen3.py", "llama.py", "__init__.py"):
                (package / "models" / name).write_text("")
            (package / "utils.py").write_text('MODEL_REMAPPING = {"mistral": "llama", "ghost": "absent"}\n')
            sys.path.insert(0, temporary)
            try:
                sys.modules.pop("mlx_lm", None)
                self.assertEqual(orvlet_train.mlx_lm_architectures(), ["llama", "mistral", "qwen3"])
                self.assertNotIn("mlx_lm", sys.modules)
            finally:
                sys.path.remove(temporary)

    def test_absent_mlx_lm_has_no_list(self):
        with patch("importlib.util.find_spec", return_value=None):
            self.assertIsNone(orvlet_train.mlx_lm_architectures())


if __name__ == "__main__":
    unittest.main()
