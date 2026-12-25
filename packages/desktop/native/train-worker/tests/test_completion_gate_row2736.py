# SPDX-License-Identifier: Apache-2.0
"""Row 2736: the dataset-build completion gate (no model needed). Run: python3 -m unittest test_completion_gate_row2736 (from tests/)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from orvlet_completion_gate import MIN_COMPLETION_TOKENS, completion_counts, refusal  # noqa: E402


class Cached(list):
    """mlx-lm's CacheDataset yields (tokens, prompt offset)."""


class CompletionGate(unittest.TestCase):
    def test_a_boundary_with_zero_completion_tokens_is_refused(self):
        data = Cached([(list(range(40)), 10), (list(range(30)), 30), (list(range(50)), 20)])
        counts = completion_counts(data, 128)
        self.assertEqual([n for _, n in counts], [30, 0, 30])
        message = refusal(counts)
        self.assertIn("row 2 keeps 0", message)
        self.assertIn("refused", message)

    def test_a_clean_dataset_passes_and_the_limit_is_ten(self):
        self.assertEqual(MIN_COMPLETION_TOKENS, 10)
        self.assertIsNone(refusal(completion_counts(Cached([(list(range(25)), 15), (list(range(40)), 5)]), 128)))
        self.assertIsNotNone(refusal(completion_counts(Cached([(list(range(24)), 15)]), 128)))

    def test_the_context_limit_can_cut_away_the_completion(self):
        counts = completion_counts(Cached([(list(range(300)), 100)]), 105)
        self.assertEqual(counts[0][1], 5)
        self.assertIsNotNone(refusal(counts))


if __name__ == "__main__":
    unittest.main()
