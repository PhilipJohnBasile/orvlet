# SPDX-License-Identifier: Apache-2.0
"""Row 2788: evolutionary merge search - convergence, budgets, bit-exact replay, refusals (specs/merge-search-row2788.md)."""
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from safetensors.numpy import load_file, save_file

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_merge_search as ms  # noqa: E402

CONFIG = {"model_type": "tiny", "architectures": ["TinyForCausalLM"], "hidden_size": 4, "vocab_size": 3}


def make(root, name, value, seed=0):
    folder = Path(root) / name
    folder.mkdir()
    (folder / "config.json").write_text(json.dumps(CONFIG))
    (folder / "tokenizer.json").write_text("tok")
    rng = np.random.default_rng(seed)
    save_file({"model.layers.0.w": (rng.normal(size=(8, 8)) * 0.1 + value).astype(np.float32),
               "model.layers.1.w": np.full((4,), value, dtype=np.float32)}, str(folder / "model.safetensors"))
    return str(folder)


def distance_scorer(target):
    """Held-out loss stand-in: distance of the merged layer-1 tensor from a target value."""
    return lambda folder: float(np.abs(load_file(str(Path(folder) / "model.safetensors"))["model.layers.1.w"] - target).mean())


class Core(unittest.TestCase):
    def test_converges_on_synthetic_objective(self):
        target = np.array([0.9, 0.1, 0.6])
        result = ms.run_search(lambda m, x, i: float(((np.array(x) - target) ** 2).sum()), ["linear"], 3, seed=1, max_candidates=120, max_seconds=60)
        baseline = result["history"][0]["score"]
        self.assertAlmostEqual(baseline, 0.16 + 0.16 + 0.01, places=3)
        self.assertLess(result["best"]["score"], 0.02)
        self.assertEqual(result["stopReason"], "max-candidates")
        self.assertEqual(len(result["history"]), 120)

    def test_seeded_runs_repeat_and_best_never_worse_than_baseline(self):
        f = lambda m, x, i: float(np.sum(np.square(np.array(x) - 0.3)))
        a = ms.run_search(f, ["linear"], 2, seed=5, max_candidates=30, max_seconds=60)
        b = ms.run_search(f, ["linear"], 2, seed=5, max_candidates=30, max_seconds=60)
        self.assertEqual([h["x"] for h in a["history"]], [h["x"] for h in b["history"]])
        self.assertLessEqual(a["best"]["score"], a["history"][0]["score"])

    def test_method_choice_can_win(self):
        f = lambda m, x, i: 0.0 if m == "slerp" else 1.0
        result = ms.run_search(f, ["linear", "slerp"], 2, seed=0, max_candidates=6, max_seconds=60)
        self.assertEqual(result["best"]["method"], "slerp")

    def test_time_budget_stops_without_exceeding(self):
        now = [0.0]

        def evaluate(m, x, i):
            now[0] += 10.0
            return 1.0 / (i + 1)

        result = ms.run_search(evaluate, ["linear"], 2, seed=0, max_candidates=100, max_seconds=35, clock=lambda: now[0])
        self.assertEqual(result["stopReason"], "max-seconds")
        self.assertLessEqual(now[0], 35)
        self.assertEqual(len(result["history"]), 3)

    def test_memory_budget_stops_with_best_so_far(self):
        used = [0]

        def evaluate(m, x, i):
            used[0] += 100
            return 5.0 - i

        result = ms.run_search(evaluate, ["linear"], 2, seed=0, max_candidates=100, max_seconds=60, memory_ok=lambda: used[0] < 400)
        self.assertEqual((result["stopReason"], len(result["history"])), ("max-memory", 4))
        self.assertEqual(result["best"]["index"], 3)

    def test_decode_forms(self):
        self.assertEqual(ms.decode("slerp", [0.25], ["a", "b"])["params"], {"t": 0.25})
        ties = ms.decode("ties", [0.0], ["a", "b", "c"])
        self.assertEqual((ties["base"], ties["models"], ties["params"]), ("a", ["b", "c"], {"density": 0.05}))
        self.assertEqual(ms.decode("linear", [0, 0], ["a", "b"])["weights"], [1.0, 1.0])

    def test_request_refusals(self):
        for count, methods in ((1, ["linear"]), (5, ["linear"]), (3, ["slerp"]), (2, ["ties"]), (2, []), (2, ["dare"])):
            with self.assertRaises(ms.SearchRefused):
                ms.check_request(count, methods)


class Files(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.a, self.b = make(self.root, "a", 0.0, 1), make(self.root, "b", 1.0, 2)
        self.data = Path(self.root) / "held.jsonl"
        self.data.write_text('{"text": "x"}\n')

    def tearDown(self):
        self.tmp.cleanup()

    def run_search(self, out, **kwargs):
        kwargs.setdefault("scorer", distance_scorer(0.8))
        return ms.search([self.a, self.b], self.data, Path(self.root) / out, **kwargs)

    def test_search_beats_equal_merge_and_replays_bit_for_bit(self):
        events = []
        recipe = self.run_search("best", methods=("linear", "slerp"), seed=3, max_candidates=40, progress=events.append)
        self.assertLess(recipe["best"]["score"], recipe["baseline"]["score"])
        self.assertAlmostEqual(recipe["baseline"]["score"], 0.3, places=4)
        self.assertEqual(len(events), len(recipe["candidates"]))
        out = Path(self.root) / "best"
        self.assertTrue((out / "model.safetensors").is_file() and (out / "recipe.json").is_file())
        self.assertFalse(Path(self.root, "best.search-scratch").exists())
        self.assertEqual(hashlib.sha256((out / "model.safetensors").read_bytes()).hexdigest(), recipe["best"]["outputSha256"])
        self.assertEqual([m["indexSha256"] for m in recipe["models"]], [ms.fingerprint(self.a)["indexSha256"], ms.fingerprint(self.b)["indexSha256"]])
        result = ms.replay(out / "recipe.json", Path(self.root) / "again")
        self.assertTrue(result["match"])
        self.assertEqual((out / "model.safetensors").read_bytes(), (Path(self.root) / "again" / "model.safetensors").read_bytes())

    def test_replay_refuses_changed_weights(self):
        self.run_search("best", max_candidates=3)
        save_file({"model.layers.0.w": np.zeros((8, 8), np.float32), "model.layers.1.w": np.zeros(4, np.float32)}, str(Path(self.a) / "model.safetensors"))
        with self.assertRaises(ms.SearchRefused):
            ms.replay(Path(self.root) / "best" / "recipe.json", Path(self.root) / "again")
        self.assertFalse((Path(self.root) / "again").exists())

    def test_never_overwrites_and_cleans_scratch(self):
        (Path(self.root) / "taken").mkdir()
        with self.assertRaises(ms.SearchRefused):
            self.run_search("taken")
        self.run_search("ok", max_candidates=2)
        self.assertEqual(sorted(p.name for p in Path(self.root).iterdir()), ["a", "b", "held.jsonl", "ok", "taken"])
        with self.assertRaises(ms.SearchRefused):
            self.run_search("ok")

    def test_memory_budget_refuses_before_any_work(self):
        with self.assertRaises(ms.SearchRefused):
            self.run_search("nomem", max_memory_bytes=1, memory_probe=lambda: 10)
        self.assertFalse((Path(self.root) / "nomem").exists())

    def test_memory_budget_stops_after_first_candidate(self):
        probes = iter([0, 0, 10**9, 10**9, 10**9, 10**9, 10**9, 10**9])
        recipe = self.run_search("lowmem", max_memory_bytes=10**6, memory_probe=lambda: next(probes, 10**9), max_candidates=10)
        self.assertEqual((recipe["stopReason"], len(recipe["candidates"])), ("max-memory", 1))

    def test_shape_mismatch_refused(self):
        bad = Path(self.root) / "bad"
        bad.mkdir()
        (bad / "config.json").write_text(json.dumps(CONFIG))
        (bad / "tokenizer.json").write_text("tok")
        save_file({"model.layers.0.w": np.zeros((2, 2), np.float32), "model.layers.1.w": np.zeros(4, np.float32)}, str(bad / "model.safetensors"))
        with self.assertRaises(ms.MergeRefused):
            ms.search([self.a, str(bad)], self.data, Path(self.root) / "x", scorer=distance_scorer(0))
        self.assertFalse((Path(self.root) / "x").exists())


if __name__ == "__main__":
    unittest.main()
