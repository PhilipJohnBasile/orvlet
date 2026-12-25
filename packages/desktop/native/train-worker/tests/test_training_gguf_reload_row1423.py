# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Reload of a converted 16-bit GGUF for the held-out report (specs/training-evaluation-v153-row1423.md).

Writes small GGUF files with llama.cpp's bundled gguf-py writer and reloads them into a tiny MLX
module through the worker's ``load_gguf_model``. Needs MLX and numpy (the Python add-on); skipped
without them.
"""

import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

WORKER = Path(__file__).resolve().parents[1]
GGUF_PY = WORKER.parents[1] / "resources" / "orvlet-engine" / "gguf-converter" / "gguf-py"
sys.path.insert(0, str(WORKER))

import orvlet_training_evaluation_v153_row1423 as evaluation  # noqa: E402

HAS_MLX = importlib.util.find_spec("mlx") is not None and importlib.util.find_spec("numpy") is not None


@unittest.skipUnless(HAS_MLX and GGUF_PY.is_dir(), "needs MLX, numpy and the bundled gguf-py")
class GGUFReloadTests(unittest.TestCase):
    def setUp(self):
        import mlx.core as mx
        import mlx.nn as nn
        import numpy as np

        if str(GGUF_PY) not in sys.path:
            sys.path.insert(0, str(GGUF_PY))
        import gguf

        self.mx, self.np, self.gguf = mx, np, gguf
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        rng = np.random.default_rng(7)
        self.embedding = rng.standard_normal((8, 4)).astype(np.float16)
        self.norm = rng.standard_normal(4).astype(np.float32)

        class Inner(nn.Module):
            def __init__(self):
                super().__init__()
                self.embed_tokens = nn.Embedding(8, 4)
                self.norm = nn.RMSNorm(4)

        class Model(nn.Module):
            def __init__(self):
                super().__init__()
                self.model = Inner()

        # The converter input: the same values the GGUF should hold.
        self.make_model = lambda: self._model(Model)
        self.vocabulary = {f"t{index}": index for index in range(8)}

    def _model(self, cls):
        model = cls()
        model.load_weights(
            [("model.embed_tokens.weight", self.mx.array(self.embedding)), ("model.norm.weight", self.mx.array(self.norm))],
            strict=True,
        )
        return model

    def tearDown(self):
        self.temporary.cleanup()

    def write(self, name, embedding, *, include_norm=True, tokens=None):
        path = self.root / name
        writer = self.gguf.GGUFWriter(str(path), "qwen3")
        writer.add_block_count(0)
        writer.add_token_list(tokens or [f"t{index}" for index in range(8)])
        writer.add_tensor("token_embd.weight", embedding)
        if include_norm:
            writer.add_tensor("output_norm.weight", self.norm)
        writer.write_header_to_file()
        writer.write_kv_data_to_file()
        writer.write_tensors_to_file()
        writer.close()
        return path

    def reload(self, path):
        model = self.make_model()
        tokenizer = type("Tokenizer", (), {"get_vocab": lambda _self: dict(self.vocabulary)})()
        statistics = {}
        with patch("mlx_lm.utils.load", return_value=(model, tokenizer)):
            loaded = evaluation.load_gguf_model(str(path), str(self.root), str(GGUF_PY), statistics)
        return loaded, statistics

    def test_reloads_every_parameter_from_the_gguf_tensors(self):
        path = self.write("exact.gguf", self.embedding)
        (model, _), statistics = self.reload(path)
        self.assertEqual(statistics["tensors"], {"status": "measured", "compared": 2, "identical": 2, "maxAbsDifference": 0.0})
        self.assertEqual(statistics["tokenizer"], {"status": "measured", "ggufTokens": 8, "vocabularyTokens": 8, "matching": 8})
        self.np.testing.assert_array_equal(self.np.array(model.model.embed_tokens.weight), self.embedding)

    def test_a_rearranged_tensor_is_counted_and_never_reloaded_as_equivalent(self):
        # Llama's converter permutes query/key rows; any rearrangement makes the reload refuse.
        path = self.write("permuted.gguf", self.embedding[::-1].copy(), tokens=["t0", "x", "t2", "t3", "t4", "t5", "t6", "t7"])
        statistics = {}
        with self.assertRaisesRegex(evaluation.GGUFReloadError, "changed some tensors"):
            model = self.make_model()
            tokenizer = type("Tokenizer", (), {"get_vocab": lambda _self: dict(self.vocabulary)})()
            with patch("mlx_lm.utils.load", return_value=(model, tokenizer)):
                evaluation.load_gguf_model(str(path), str(self.root), str(GGUF_PY), statistics)
        self.assertEqual(statistics["tensors"]["identical"], 1)
        self.assertGreater(statistics["tensors"]["maxAbsDifference"], 0)
        self.assertEqual(statistics["tokenizer"]["matching"], 7)

    def test_a_parameter_without_a_gguf_tensor_refuses_the_reload(self):
        path = self.write("partial.gguf", self.embedding, include_norm=False)
        with self.assertRaisesRegex(evaluation.GGUFReloadError, "no tensor for a model parameter"):
            self.reload(path)

    def test_evaluate_reports_gguf_statistics_and_its_fixed_refusal_reason(self):
        split = self.root / "valid.jsonl"
        split.write_text('{"prompt":"a","completion":"b"}\n', encoding="utf-8")
        import hashlib

        config = self.root / "evaluation.json"
        result = self.root / "result.json"
        config.write_text(
            json.dumps(
                {
                    "splitPath": str(split),
                    "splitSHA256": hashlib.sha256(split.read_bytes()).hexdigest(),
                    "maxExamples": 1,
                    "resultPath": str(result),
                    "baseModelPath": "base",
                    "adapterDirectory": "adapter",
                    "fusedModelPath": str(self.root),
                    "hyperparameters": {"method": "sft", "maxSequenceLength": 64},
                    "gguf": {"path": str(self.write("partial.gguf", self.embedding, include_norm=False)), "configDirectory": str(self.root), "ggufPy": str(GGUF_PY)},
                }
            ),
            encoding="utf-8",
        )
        original = evaluation._model_value

        def measured(model_path, adapter_directory, directory, method, hyperparameters, count, references=None, after_load=None, loader=None):
            if loader is not None:
                return original(model_path, adapter_directory, directory, method, hyperparameters, count, references, after_load, loader)
            return 1.0

        model = self.make_model()
        tokenizer = type("Tokenizer", (), {"get_vocab": lambda _self: dict(self.vocabulary)})()
        with patch.object(evaluation, "_model_value", side_effect=measured), patch("mlx_lm.utils.load", return_value=(model, tokenizer)):
            output = evaluation.evaluate_training_artifacts(config)
        self.assertEqual(output["measurements"]["reloadedFusedModel"], {"status": "missing", "reason": "The GGUF file has no tensor for a model parameter."})
        self.assertEqual(output["greedyOutputs"]["status"], "missing")
        self.assertEqual(output["gguf"]["tensors"]["status"], "missing")
        self.assertEqual(json.loads(result.read_text(encoding="utf-8"))["gguf"], output["gguf"])


if __name__ == "__main__":
    unittest.main()
