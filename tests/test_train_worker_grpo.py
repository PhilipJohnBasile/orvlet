"""Focused math and data tests for the local GRPO worker; no model is loaded or downloaded."""
import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "packages/desktop/native/train-worker"
sys.path.insert(0, str(WORKER))

from orvlet_grpo import exact_match_reward, group_advantages, normalize_answer, prepare_dataset


class AnswerAndGroupTests(unittest.TestCase):
    def test_reward_uses_unicode_casefold_and_collapsed_whitespace_but_keeps_punctuation(self):
        self.assertEqual(normalize_answer("  ＦＬＡＧ\tStraße\n  "), "flag strasse")
        self.assertEqual(exact_match_reward("Ａnswer  ONE", "answer\tone"), 1.0)
        self.assertEqual(exact_match_reward("red.", "red"), 0.0)
        self.assertEqual(exact_match_reward(" \n ", ""), 0.0)

    def test_group_advantages_are_population_normalized_and_skip_uniform_rewards(self):
        self.assertEqual(group_advantages([0, 1, 0, 1]), [-1.0, 1.0, -1.0, 1.0])
        self.assertIsNone(group_advantages([0, 0, 0, 0]))
        with self.assertRaisesRegex(ValueError, "at least two finite rewards"):
            group_advantages([1])
        with self.assertRaisesRegex(ValueError, "finite rewards"):
            group_advantages([0, math.nan])

    def test_dataset_preparation_tokenizes_only_the_prompt_and_keeps_answer_as_reward_target(self):
        class Tokenizer:
            def apply_chat_template(self, messages, tokenize, add_generation_prompt):
                self.last = (messages, tokenize, add_generation_prompt)
                return [10, 11, 12]

        tokenizer = Tokenizer()
        with tempfile.TemporaryDirectory() as directory:
            content = json.dumps({"prompt": "q", "completion": "expected"}) + "\n"
            Path(directory, "train.jsonl").write_text(content, encoding="utf-8")
            train, valid, train_lengths, valid_lengths = prepare_dataset(directory, tokenizer, 8)
        self.assertEqual(train, [([10, 11, 12], "expected")])
        self.assertEqual(valid, [])
        self.assertEqual(train_lengths, [3])
        self.assertEqual(valid_lengths, [])
        self.assertEqual(tokenizer.last, ([{"role": "user", "content": "q"}], True, True))


class SamplingTokenTypeTests(unittest.TestCase):
    """mlx-lm 0.31+ yields Python ints from generate_step; older releases yield scalar arrays."""

    def run_sample(self, tokens):
        import types
        from unittest import mock

        import orvlet_grpo

        class Scalar:
            def __init__(self, value):
                self.value = value

            def item(self):
                return self.value

        fake_generate = types.ModuleType("mlx_lm.generate")
        fake_generate.generate_step = lambda prompt, model, max_tokens, sampler: ((t, None) for t in tokens(Scalar))
        fake_sample = types.ModuleType("mlx_lm.sample_utils")
        fake_sample.make_sampler = lambda temperature: None
        fake_core = types.ModuleType("mlx.core")
        fake_core.array = lambda value: value

        class Tokenizer:
            def decode(self, ids):
                return " ".join(str(i) for i in ids)

        modules = {"mlx": types.ModuleType("mlx"), "mlx.core": fake_core, "mlx_lm": types.ModuleType("mlx_lm"),
                   "mlx_lm.generate": fake_generate, "mlx_lm.sample_utils": fake_sample}
        with mock.patch.dict(sys.modules, modules):
            return orvlet_grpo._sample_response(None, Tokenizer(), [1, 2], 8, 0.7, 99)

    def test_python_int_tokens_from_current_mlx_lm_are_accepted(self):
        self.assertEqual(self.run_sample(lambda _: [5, 6, 99]), ([5, 6, 99], "5 6"))

    def test_scalar_array_tokens_from_older_mlx_lm_are_accepted(self):
        self.assertEqual(self.run_sample(lambda Scalar: [Scalar(7), Scalar(99)]), ([7, 99], "7"))


class MlxObjectiveTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import mlx.core as mx
        except ImportError as error:
            raise unittest.SkipTest(f"MLX is unavailable in this Python: {error}")
        cls.mx = mx

    def test_log_softmax_matches_mlx_nn_and_stays_finite_for_large_logits(self):
        mx = self.mx
        import mlx.nn as nn
        from orvlet_grpo import log_softmax

        logits = mx.array([[1.0, 2.0, 3.0], [1000.0, 1001.0, -1000.0]], dtype=mx.float32)
        ours = log_softmax(logits)
        theirs = nn.log_softmax(logits, axis=-1)
        mx.eval(ours, theirs)
        self.assertLess(float(mx.max(mx.abs(ours - theirs)).item()), 1e-4)
        self.assertTrue(bool(mx.all(mx.isfinite(ours[:, :2])).item()))

    def test_clipping_matches_ppo_minimum_and_masks_padding(self):
        mx = self.mx
        from orvlet_grpo import grpo_objective

        policy = mx.array([[math.log(1.5)], [math.log(0.5)]], dtype=mx.float32)
        old = mx.zeros_like(policy)
        reference = policy
        mask = mx.array([[True], [True]])
        loss = grpo_objective(policy, old, reference, mask, [1.0, -1.0], 0.2, 0.0)
        mx.eval(loss)
        self.assertAlmostEqual(float(loss.item()), -0.2, places=5)

        policy = mx.array([[-0.45, -0.48], [-0.55, -0.2]], dtype=mx.float32)
        old = mx.array([[-0.5, -0.5], [-0.5, -0.5]], dtype=mx.float32)
        reference = mx.array([[-0.5, -0.5], [-0.5, -0.5]], dtype=mx.float32)
        mask = mx.array([[True, True], [True, False]])

        def objective(current):
            return grpo_objective(current, old, reference, mask, [1.0, -1.0], 0.2, 0.04)

        value, gradient = mx.value_and_grad(objective)(policy)
        mx.eval(value, gradient)
        self.assertTrue(bool(mx.all(mx.isfinite(gradient)).item()))
        self.assertGreater(float(mx.sum(gradient * gradient).item()), 0.0)
        self.assertEqual(float(gradient[1, 1].item()), 0.0, "padding has no policy gradient")

    def test_gradient_guard_refuses_zero_and_non_finite_gradients(self):
        from orvlet_grpo import _valid_gradients

        mx = self.mx
        with self.assertRaisesRegex(ValueError, "zero gradients"):
            _valid_gradients(mx.array(0.0), {"lora": mx.array([0.0])})
        with self.assertRaisesRegex(ValueError, "non-finite gradient"):
            _valid_gradients(mx.array(0.0), {"lora": mx.array([math.nan])})

    def test_gradient_guard_returns_the_norm_of_gradients_ready_for_the_optimizer(self):
        from orvlet_grpo import _valid_gradients

        mx = self.mx
        loss, norm = _valid_gradients(mx.array(2.0), {"lora": mx.array([3.0, 4.0])})
        self.assertEqual(loss, 2.0)
        self.assertEqual(norm, 5.0)


if __name__ == "__main__":
    unittest.main()
