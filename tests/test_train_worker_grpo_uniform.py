"""GRPO uniform-reward batches are skipped, not fatal (specs/train-grpo.md); real tiny MLX model, scripted rollouts."""
import io
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

WORKER = Path(__file__).resolve().parents[1] / "packages/desktop/native/train-worker"
sys.path.insert(0, str(WORKER))

try:
    import mlx.core as mx
    from mlx_lm.models import qwen2
except ImportError as error:  # pragma: no cover - depends on the local Python add-on
    raise unittest.SkipTest(f"MLX is unavailable in this Python: {error}")

import orvlet_grpo  # noqa: E402

PROMPT = [1, 2, 3]


def tiny_model():
    mx.random.seed(0)
    return qwen2.Model(qwen2.ModelArgs(
        model_type="qwen2", hidden_size=32, num_hidden_layers=2, intermediate_size=64, num_attention_heads=2,
        num_key_value_heads=1, rms_norm_eps=1e-6, vocab_size=64, tie_word_embeddings=True))


def group(rewards):
    return [{"sequence": PROMPT + [5 + index, 9], "promptLength": len(PROMPT), "reward": reward}
            for index, reward in enumerate(rewards)]


class Recorder:
    def __init__(self):
        self.reports = []

    def on_grpo_loss_report(self, info):
        self.reports.append(info)

    def on_grpo_validation_report(self, info):
        pass


def run(script, limit, directory):
    """Each script entry is one batch: True = rewards differ (an update), False = every answer scored the same."""
    batches = iter(script)

    def scripted(*_args, **_kwargs):
        return [group([0.0, 1.0] if next(batches) else [1.0, 1.0])]

    args = types.SimpleNamespace(
        seed=0, num_layers=2, lora_parameters={"rank": 2, "dropout": 0.0, "scale": 1.0}, resume_adapter_file=None,
        adapter_path=directory, grpo_group_size=2, grpo_temperature=1.0, grpo_clip_epsilon=0.2,
        grpo_kl_coefficient=0.0, grpo_epochs=1, batch_size=1, iters=len(script), learning_rate=1e-2,
        max_seq_length=16, steps_per_eval=1000, val_batches=0, grpo_uniform_batch_limit=limit)
    tokenizer = types.SimpleNamespace(eos_token_id=9)
    model, recorder = tiny_model(), Recorder()
    with mock.patch.object(orvlet_grpo, "_sample_groups", scripted):
        result = orvlet_grpo.train_grpo(args, model, tokenizer, [(PROMPT, "a"), (PROMPT, "b")], [], recorder,
                                        len(script), 0)
    return result, recorder.reports


class UniformBatchTests(unittest.TestCase):
    def test_uniform_batches_are_skipped_and_training_continues(self):
        with tempfile.TemporaryDirectory() as directory:
            result, reports = run([False, True, False, True], limit=8, directory=directory)
        self.assertEqual(result, {"iteration": 4, "updates": 2, "stopReason": None})
        self.assertEqual([r["iteration"] for r in reports], [1, 2, 3, 4])
        self.assertEqual([r["train_loss"] is None for r in reports], [True, False, True, False])
        self.assertEqual([r["gradient_norm"] is None for r in reports], [True, False, True, False])
        self.assertEqual([r["skipped_batches"] for r in reports], [1, 1, 2, 2])
        self.assertEqual(reports[0]["train_reward"], 1.0)

    def test_consecutive_uniform_window_after_an_update_finishes_early(self):
        with tempfile.TemporaryDirectory() as directory:
            result, reports = run([True, False, True, False, False, True, True], limit=2, directory=directory)
        self.assertEqual(result, {"iteration": 5, "updates": 2, "stopReason": "noRewardVariance"})
        self.assertEqual(len(reports), 5, "no batch after the window is sampled")

    def test_uniform_window_before_any_update_fails_plainly(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "identical rewards for 3 consecutive batches before any update"):
                run([False, False, False, True], limit=3, directory=directory)

    def test_limit_is_validated(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "grpoUniformBatchLimit"):
                run([True], limit=0, directory=directory)


class WorkerSavesAppliedUpdatesTests(unittest.TestCase):
    def test_an_error_after_an_update_still_saves_the_adapter_first(self):
        import orvlet_train

        def failing_train(args, model, tokenizer, train_set, valid_set, callback, total, start, exact_state=None):
            callback.on_grpo_loss_report({
                "iteration": 1, "train_loss": 0.5, "train_reward": 0.5, "gradient_norm": 1.0, "skipped_batches": 0,
                "learning_rate": 1e-4, "iterations_per_second": 1.0, "tokens_per_second": 1.0, "trained_tokens": 4,
                "elapsed_seconds": 0.1, "active_memory_bytes": 1, "peak_memory_bytes": 1})
            raise RuntimeError("simulated failure after an applied update")

        class Control:
            request = None

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            job = root / "job.json"
            job.write_text(json.dumps({
                "modelPath": str(root / "model"), "dataDirectory": str(root / "data"), "adapterDirectory": str(root / "adapter"),
                "iterations": 5, "saveEvery": 1000,
                "hyperparameters": {"method": "grpo", "numLayers": 1, "batchSize": 1, "learningRate": 1e-4,
                                    "maxSequenceLength": 16, "rank": 1, "scale": 1.0}}), encoding="utf-8")
            out = io.StringIO()
            with mock.patch.object(orvlet_train, "_stdout", out), mock.patch.object(orvlet_train, "Control", Control), \
                    mock.patch("mlx_lm.utils.load", lambda *a, **k: (tiny_model(), types.SimpleNamespace())), \
                    mock.patch.object(orvlet_grpo, "prepare_dataset", lambda *a: ([(PROMPT, "a")], [], [3], [])), \
                    mock.patch.object(orvlet_grpo, "train_grpo", failing_train):
                with self.assertRaisesRegex(RuntimeError, "simulated failure"):
                    orvlet_train.train(str(job))
            events = [json.loads(line) for line in out.getvalue().splitlines()]
            self.assertEqual([e["event"] for e in events][-2:], ["progress", "checkpoint"])
            self.assertEqual(events[-1], {"iteration": 1, "file": "0000001_adapters.safetensors", "event": "checkpoint"})
            self.assertTrue((root / "adapter" / "adapters.safetensors").is_file())
            self.assertTrue((root / "adapter" / "0000001_adapters.safetensors").is_file())


if __name__ == "__main__":
    unittest.main()
