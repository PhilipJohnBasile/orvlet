# SPDX-License-Identifier: Apache-2.0
"""Row 2798 unit tests: python3 -m unittest tests/test_difficulty_band_row2798.py (from the train-worker folder)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_difficulty_band as db

VERIFIER = [sys.executable, "-c",
            "import json,sys;d=json.load(sys.stdin);sys.exit(0 if d['completion'].strip()==str(d['expected']) else 1)"]
ROWS = [{"id": "a", "prompt": "1+1", "expected": 2}, {"id": "b", "prompt": "2+2", "expected": 4},
        {"id": "c", "prompt": "3+3", "expected": 6}, {"id": "d", "prompt": "4+4", "expected": 8}]
# Scripted generator: row a always right, b right 3/4, c right 1/4, d never.
RIGHT = {"a": 4, "b": 3, "c": 1, "d": 0}


def scripted(prompt, k):
    row = next(r for r in ROWS if r["prompt"] == prompt)
    return [str(row["expected"]) if i < RIGHT[row["id"]] else "nope" for i in range(k)]


class DifficultyBandTests(unittest.TestCase):
    def test_counts_and_bands(self):
        scores = db.score_rows(ROWS, scripted, VERIFIER, 4)
        self.assertEqual([(s["attempts"], s["passes"]) for s in scores], [(4, 4), (4, 3), (4, 1), (4, 0)])
        self.assertEqual(db.band_scores(scores), {"a": "easy", "b": "medium", "c": "hard", "d": "hard"})
        self.assertEqual(db.band_scores(scores, easy_min=0.7, hard_max=0.0)["c"], "medium")

    def test_keep_passing_completion(self):
        scores = db.score_rows(ROWS, scripted, VERIFIER, 4, keep_passing=True)
        self.assertEqual([s["passingCompletion"] for s in scores], ["2", "4", "6", None])

    def test_unscored_and_bad_thresholds(self):
        self.assertIsNone(db.band_scores([{"id": "x", "attempts": 0, "passes": 0}])["x"])
        with self.assertRaises(ValueError):
            db.band_for_rate(0.5, 0.3, 0.3)

    def test_verifier_errors_are_counted_and_not_passes(self):
        self.assertEqual(db.run_verifier(["/nonexistent/verifier"], {}), "error")
        self.assertEqual(db.run_verifier([sys.executable, "-c", "import time;time.sleep(5)"], {}, timeout=0.2), "error")
        self.assertEqual(db.run_verifier([sys.executable, "-c", "raise SystemExit(3)"], {}), "fail")
        scores = db.score_rows(ROWS[:1], scripted, ["/nonexistent/verifier"], 4)
        self.assertEqual((scores[0]["passes"], scores[0]["errors"]), (0, 4))


if __name__ == "__main__":
    unittest.main()
