# SPDX-License-Identifier: Apache-2.0
"""Row 2793: layer-removal ranking, cut selection, prediction vs measurement, build and healing on a tiny llama."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

import mlx.core as mx
from mlx.utils import tree_flatten
from mlx_lm.models import llama
from mlx_lm.utils import load_model

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_layer_prune as lp
import orvlet_layer_stack as ls

LAYERS = 6
CONFIG = {"model_type": "llama", "hidden_size": 32, "num_hidden_layers": LAYERS, "intermediate_size": 64, "num_attention_heads": 4,
          "num_key_value_heads": 2, "rms_norm_eps": 1e-5, "vocab_size": 50, "tie_word_embeddings": True, "rope_theta": 10000.0,
          "head_dim": 8}


def make_model(root, name="src"):
    mx.random.seed(7)
    args = llama.ModelArgs.from_dict(CONFIG)
    model = llama.Model(args)
    # make layer 2 a near-no-op so the ranking has structure
    for index, scale in ((2, 0.0),):
        for _k, layer in [(index, model.model.layers[index])]:
            layer.self_attn.o_proj.weight = layer.self_attn.o_proj.weight * scale
            layer.mlp.down_proj.weight = layer.mlp.down_proj.weight * scale
    mx.eval(model.parameters())
    folder = Path(root) / name
    folder.mkdir()
    (folder / "config.json").write_text(json.dumps(CONFIG))
    mx.save_safetensors(str(folder / "model.safetensors"), dict(tree_flatten(model.parameters())))
    return str(folder)


def sequences():
    return [[(3 * i + j) % 50 for j in range(12)] for i in range(8)]


class Prune(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.src = make_model(self.root)
        self.model, _ = load_model(Path(self.src))
        self.seqs = sequences()

    def tearDown(self):
        self.tmp.cleanup()

    def test_skip_is_restored_and_changes_loss(self):
        base = lp.dataset_loss(self.model, self.seqs)
        layers = list(lp.inner(self.model).layers)
        with lp.skipping(self.model, [1, 3]):
            self.assertNotEqual(lp.dataset_loss(self.model, self.seqs), base)
        self.assertEqual(list(lp.inner(self.model).layers), layers)
        self.assertAlmostEqual(lp.dataset_loss(self.model, self.seqs), base, places=6)

    def test_ranking_orders_by_delta_and_noop_layer_is_cheapest(self):
        base, single = lp.ablate(self.model, self.seqs)
        deltas = {i: single[i] - base for i in single}
        self.assertEqual(len(deltas), LAYERS)
        self.assertAlmostEqual(deltas[2], 0.0, places=5)  # zeroed residual branch: bypassing it changes nothing
        order = lp.rank(deltas)
        self.assertEqual(min(deltas, key=lambda i: abs(deltas[i])), 2)
        self.assertEqual([deltas[i] for i in order], sorted(deltas.values()))

    def test_selection_modes(self):
        deltas = {0: 5.0, 1: 0.2, 2: 0.0, 3: 0.3, 4: 4.0, 5: 0.1}
        self.assertEqual(lp.select_cut(deltas, 6, 2, "rank"), [2, 5])
        self.assertEqual(lp.select_cut(deltas, 6, 2, "contiguous"), [1, 2])
        self.assertEqual(lp.select_cut(deltas, 6, 3, "contiguous"), [1, 2, 3])
        self.assertEqual(lp.select_cut(deltas, 6, 2, "rank", keep_last=1), [1, 2])
        steps = iter([{0: 5.0, 1: 0.2, 2: 0.0, 3: 0.3, 4: 4.0, 5: 0.1}, {0: 5.0, 1: 0.9, 3: 0.3, 4: 4.0, 5: 0.1}])
        self.assertEqual(lp.select_cut(deltas, 6, 2, "greedy", greedy_step=lambda r, c: next(steps)), [2, 5])
        with self.assertRaises(lp.PruneRefused):
            lp.select_cut(deltas, 6, 5, "rank", keep_first=2)
        with self.assertRaises(lp.PruneRefused):
            lp.select_cut(deltas, 6, 2, "nope")

    def test_kept_ranges(self):
        self.assertEqual(lp.kept_ranges(6, [2]), [[0, 2], [3, 6]])
        self.assertEqual(lp.kept_ranges(6, [0, 1, 5]), [[2, 5]])
        self.assertEqual(lp.kept_ranges(6, [2, 3]), [[0, 2], [4, 6]])

    def test_split_and_samples(self):
        train, held = lp.split(list(range(8)), 0.25)
        self.assertEqual((len(train), len(held)), (6, 2))
        self.assertTrue(set(map(str, train)).isdisjoint(map(str, held)))
        train, held = lp.split([[1, 2], [3, 4]], 0.25)
        self.assertEqual((len(train), len(held)), (1, 1))
        data = Path(self.root) / "d.jsonl"
        data.write_text('{"text":"a b"}\n{"prompt":"p","completion":"c"}\n{"messages":[{"role":"user","content":"hi"}]}\n\n')
        self.assertEqual(lp.read_samples(data), ["a b", "pc", "user: hi"])
        data.write_text("")
        with self.assertRaises(lp.PruneRefused):
            lp.read_samples(data)
        with self.assertRaises(lp.PruneRefused):
            lp.read_samples(Path(self.root) / "missing.jsonl")

    def test_end_to_end_predicted_measured_build_and_heal(self):
        out = str(Path(self.root) / "pruned")
        report = lp.prune_loaded(self.model, None, self.src, None, 4, out, "contiguous", 0, 0, 64, 0.25, 30, 4, 2, 5e-3, False, ls,
                                 sequences=self.seqs)
        self.assertEqual(report["layersAfter"], 4)
        self.assertEqual(len(report["removedLayers"]), 2)
        self.assertEqual(report["removedLayers"], sorted(report["removedLayers"]))
        deltas = {r["layer"]: r["lossDelta"] for r in report["ranking"]}
        self.assertAlmostEqual(report["predicted"]["lossChange"], sum(deltas[i] for i in report["removedLayers"]), places=9)
        # the in-memory cut and the written checkpoint agree on the ranking-set loss
        self.assertAlmostEqual(report["builtCheckpoint"]["rankingLoss"], report["measured"]["rankingLossAfter"], places=4)
        self.assertEqual(json.loads((Path(out) / "config.json").read_text())["num_hidden_layers"], 4)
        self.assertTrue((Path(out) / "layer_prune_report.json").is_file())
        self.assertTrue((Path(out) / "healing_adapter" / "adapters.safetensors").is_file())
        self.assertEqual(len(report["healing"]["trainLossCurve"]), 30)
        self.assertLess(report["healing"]["trainLossCurve"][-1], report["healing"]["trainLossCurve"][0])
        # source untouched
        self.assertEqual(json.loads((Path(self.src) / "config.json").read_text())["num_hidden_layers"], LAYERS)

    def test_single_layer_removal_prediction_is_exact(self):
        report = lp.prune_loaded(self.model, None, self.src, None, 5, None, "rank", 0, 0, 64, 0.25, 0, 4, 2, 1e-3, True, ls,
                                 sequences=self.seqs)
        lowest = min(report["ranking"], key=lambda r: r["lossDelta"])["layer"]
        self.assertEqual(report["removedLayers"], [lowest])
        self.assertAlmostEqual(report["measured"]["rankingLossChange"], report["predicted"]["lossChange"], places=4)
        self.assertAlmostEqual(report["predictionError"], 0.0, places=4)

    def test_fraction_restored(self):
        self.assertAlmostEqual(lp.fraction_restored(2.0, 3.0, 2.25), 0.75)
        self.assertIsNone(lp.fraction_restored(2.0, 2.0, 1.9))

    def test_refusals(self):
        with self.assertRaises(lp.PruneRefused):
            lp.prune_loaded(self.model, None, self.src, None, LAYERS, None, "rank", 0, 0, 64, 0.25, 0, 4, 2, 1e-3, True, ls, sequences=self.seqs)
        out = Path(self.root) / "exists"
        out.mkdir()
        with self.assertRaises(lp.PruneRefused):
            lp.prune(self.src, "x.jsonl", 4, str(out))


if __name__ == "__main__":
    unittest.main()
