# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Row 1690: shortlist drafter training (specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md).

The format tests need only the standard library. The training tests need MLX and mlx-lm and run a
tiny random Qwen3 target through both stages; they are skipped without MLX.
"""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orvlet_shortlist_drafter as sd  # noqa: E402

TARGET = {"model_type": "qwen3", "hidden_size": 64, "num_hidden_layers": 8, "vocab_size": 96,
          "intermediate_size": 128, "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 32,
          "rms_norm_eps": 1e-6, "rope_theta": 1000000, "tie_word_embeddings": False,
          "max_position_embeddings": 4096}

try:
    import mlx.core as mx  # noqa: F401
    import mlx_lm  # noqa: F401

    HAVE_MLX = True
except Exception:  # pragma: no cover - environment dependent
    HAVE_MLX = False


class FormatTests(unittest.TestCase):
    def test_config_matches_the_engine_contract(self):
        config = sd.drafter_config(TARGET, [2, 4, 5], 16, 8, 12)
        self.assertEqual(config["model_type"], "orvlet_shortlist_drafter")
        self.assertEqual(config["shortlist"], {"rank": 8, "candidates": 12})
        shapes = sd.expected_shapes(config)
        self.assertEqual(shapes["shortlist.up.weight"], [96, 8])
        self.assertEqual(shapes["shortlist.down.weight"], [8, 64])
        self.assertEqual(shapes["fuse.weight"], [64, 192])
        self.assertEqual(shapes["layer.self_attn.q_proj.weight"], [64, 128])
        self.assertIn("fuse_norms.2.weight", shapes)
        dense = sd.drafter_config(TARGET, [2, 4, 5], 16, None, None, feature_norm=False)
        self.assertIsNone(dense["shortlist"])
        self.assertNotIn("shortlist.up.weight", sd.expected_shapes(dense))
        self.assertNotIn("fuse_norms.0.weight", sd.expected_shapes(dense))

    def test_refusals(self):
        with self.assertRaises(sd.DrafterJobError):
            sd.drafter_config(dict(TARGET, model_type="llama"), [2, 4, 5], 16, 8, 12)
        with self.assertRaises(sd.DrafterJobError):
            sd.drafter_config(TARGET, [2, 4, 8], 16, 8, 12)
        with self.assertRaises(sd.DrafterJobError):
            sd.drafter_config(TARGET, [2, 4, 5], 8, 8, 12)
        with self.assertRaises(sd.DrafterJobError):
            sd.drafter_config(TARGET, [2, 4, 5], 16, 65, 12)
        with self.assertRaises(sd.DrafterJobError):
            sd.drafter_config(TARGET, [2, 4, 5], 16, 8, 2000)
        config = sd.drafter_config(TARGET, [2, 4, 5], 16, 8, 12)
        with self.assertRaises(sd.DrafterJobError):
            sd.validate_drafter_config(config, dict(TARGET, vocab_size=100))

    def test_default_layers_split_and_records(self):
        self.assertEqual(sd.default_feature_layers(28), [2, 14, 25])
        train, held = sd.split_held_out(20, 0.1, 7)
        self.assertEqual(len(held), 2)
        self.assertFalse(set(train) & set(held))
        self.assertEqual(sorted(train + held), list(range(20)))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "data.jsonl"
            path.write_text('{"prompt": "hi"}\n\n{"tokens": [1, 2]}\n', encoding="utf-8")
            self.assertEqual(len(sd.read_records(path)), 2)
            path.write_text('{"other": 1}\n', encoding="utf-8")
            with self.assertRaises(sd.DrafterJobError):
                sd.read_records(path)


@unittest.skipUnless(HAVE_MLX, "needs MLX and mlx-lm")
class TrainingTests(unittest.TestCase):
    def tiny_target(self, directory):
        import mlx.core as mx
        from mlx.utils import tree_flatten
        from mlx_lm.models import qwen3

        mx.random.seed(1690)
        model = qwen3.Model(qwen3.ModelArgs.from_dict(TARGET))
        mx.eval(model.parameters())
        folder = Path(directory) / "target"
        folder.mkdir()
        (folder / "config.json").write_text(json.dumps(TARGET), encoding="utf-8")
        mx.save_safetensors(str(folder / "model.safetensors"), dict(tree_flatten(model.parameters())))
        return model, folder

    def test_chained_training_steps_equal_sequential_chain_decoding(self):
        import mlx.core as mx

        config = sd.drafter_config(TARGET, [2, 4, 5], 16, 8, 12)
        Drafter = sd.build_modules()
        mx.random.seed(3)
        drafter = Drafter(config)
        L = 24
        tokens = mx.random.randint(0, 96, (1, L))
        hidden0 = drafter.fused(mx.random.normal((1, L, 192)))
        outputs = drafter.steps(tokens, hidden0, 3)
        layer, attention = drafter.layer, drafter.layer.self_attn
        embeddings = layer.input_layernorm(drafter.embed(tokens))

        def entry(token_index, hidden_row, position):
            x = mx.concatenate([embeddings[:, token_index:token_index + 1], layer.hidden_norm(hidden_row)], axis=-1)
            q, k, v = attention.project(x, position)
            return q, k, v, layer.hidden_norm(hidden_row)

        def finish(q, keys, values, normed):
            scores = (q * attention.scale) @ mx.concatenate(keys, axis=2).transpose(0, 1, 3, 2)
            attended = mx.softmax(scores, axis=-1) @ mx.concatenate(values, axis=2)
            h = normed + attention.o_proj(attended.transpose(0, 2, 1, 3).reshape(1, 1, -1))
            return h + layer.mlp(layer.post_attention_layernorm(h))

        for commit in (5, 18):
            keys, values = [], []
            for position in range(commit + 1):  # committed step-0 entries 0..commit (window 16)
                _, k, v, _ = entry(position, hidden0[:, position:position + 1], position)
                keys.append(k)
                values.append(v)
            hidden = outputs[0][:, commit:commit + 1]
            chain_k, chain_v = [], []
            for step in (1, 2):
                position = commit + step
                q, k, v, normed = entry(position, hidden, position)
                chain_k.append(k)
                chain_v.append(v)
                visible = [i for i in range(commit + 1) if i > position - 16]
                out = finish(q, [keys[i] for i in visible] + chain_k, [values[i] for i in visible] + chain_v, normed)
                expected = outputs[step][:, position:position + 1]
                # Single-row and full-sequence float32 kernels differ by about 1e-3 here (the
                # step-0 projection alone does), so the bound is 5e-3; a wrong visibility rule (the
                # chained query also seeing the committed entry before it twice) is far outside it.
                self.assertLess(float(mx.max(mx.abs(out - expected)).item()), 5e-3, "commit %d step %d" % (commit, step))
                wrong = finish(q, [keys[i] for i in visible] + [keys[commit]] + chain_k,
                               [values[i] for i in visible] + [values[commit]] + chain_v, normed)
                self.assertGreater(float(mx.max(mx.abs(wrong - expected)).item()), 2e-2)
                hidden = out

    def test_both_stages_train_export_and_leave_the_target_unchanged(self):
        import mlx.core as mx
        import mlx_lm

        with tempfile.TemporaryDirectory() as directory:
            model, folder = self.tiny_target(directory)
            data = Path(directory) / "data.jsonl"
            with open(data, "w", encoding="utf-8") as handle:
                for index in range(48):
                    # A learnable pattern: arithmetic sequences modulo the vocabulary.
                    start, stride = index % 90, 1 + index % 5
                    handle.write(json.dumps({"tokens": [(start + stride * i) % 96 for i in range(40)]}) + "\n")

            class Tokenizer:
                eos_token_id = 0
                eos_token_ids = [0]

            original = mlx_lm.load
            mlx_lm.load = lambda path: (model, Tokenizer())
            events = []
            try:
                code = sd.run_drafter_training({
                    "modelPath": str(folder), "dataPath": str(data), "outputDirectory": str(Path(directory) / "out"),
                    "featureLayers": [2, 4, 5], "window": 16, "rank": 8, "candidates": 12, "denseSteps": 60,
                    "shortlistSteps": 40, "batchTokens": 320, "maxSequenceLength": 40, "learningRate": 3e-3,
                    "shortlistLearningRate": 1e-2, "evalEvery": 0, "heldOutFraction": 0.2, "seed": 5, "distillTopK": 8,
                }, lambda event, **fields: events.append(dict(fields, event=event)), None)
            finally:
                mlx_lm.load = original
            self.assertEqual(code, 0, events[-1])
            out = Path(directory) / "out"
            config = json.loads((out / "config.json").read_text())
            self.assertEqual(config["shortlist"], {"rank": 8, "candidates": 12})
            weights = mx.load(str(out / "model.safetensors"))
            self.assertEqual({k: list(v.shape) for k, v in weights.items()}, sd.expected_shapes(config))
            dense = mx.load(str(out / "dense" / "model.safetensors"))
            self.assertNotIn("shortlist.up.weight", dense)
            provenance = json.loads((out / sd.PROVENANCE_NAME).read_text())
            self.assertTrue(provenance["target"]["unchangedAfterTraining"])
            curve = [loss for _, loss in provenance["losses"]["dense"]]
            self.assertLess(curve[-1], curve[0])
            shortlist_curve = [loss for _, loss in provenance["losses"]["shortlist"]]
            self.assertLess(shortlist_curve[-1], shortlist_curve[0])
            recall = provenance["evaluation"]["candidateRecall"]
            self.assertGreater(recall["trained"]["positions"], 0)
            self.assertGreaterEqual(recall["trained"]["hits"], recall["svdInitialization"]["hits"])
            probe = json.loads((out / sd.PROBE_NAME).read_text())
            self.assertEqual(len(probe["candidates"]), len(probe["tokens"]) - 1)
            self.assertEqual(events[-1]["event"], "completed")


if __name__ == "__main__":
    unittest.main()
