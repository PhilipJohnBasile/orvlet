# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Early stopping on held-out loss (specs/train-early-stopping-row-2811.md)."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from orvlet_early_stop import STOP_REASON, EarlyStopper


class EarlyStopperTest(unittest.TestCase):
    def test_disabled_never_stops(self):
        stopper = EarlyStopper(0)
        for i, loss in enumerate([1.0, 2.0, 3.0, 4.0]):
            self.assertIsNone(stopper.observe(i * 10, loss))

    def test_stops_after_patience_validations_without_improvement(self):
        stopper = EarlyStopper(3)
        results = [stopper.observe(i, loss) for i, loss in [(0, 2.0), (50, 1.5), (100, 1.6), (150, 1.7), (200, 1.55)]]
        self.assertEqual(results, [None, None, None, None, STOP_REASON])
        self.assertEqual(stopper.best_iteration, 50)
        self.assertEqual(stopper.best_loss, 1.5)

    def test_improvement_resets_patience(self):
        stopper = EarlyStopper(2)
        self.assertIsNone(stopper.observe(0, 2.0))
        self.assertIsNone(stopper.observe(1, 2.1))
        self.assertIsNone(stopper.observe(2, 1.0))
        self.assertIsNone(stopper.observe(3, 1.1))
        self.assertEqual(stopper.observe(4, 1.2), STOP_REASON)

    def test_min_delta_requires_a_real_improvement(self):
        stopper = EarlyStopper(2, 0.1)
        self.assertIsNone(stopper.observe(0, 1.0))
        self.assertIsNone(stopper.observe(1, 0.95))
        self.assertEqual(stopper.observe(2, 0.93), STOP_REASON)
        self.assertEqual(stopper.best_loss, 1.0)

    def test_non_finite_loss_is_ignored(self):
        stopper = EarlyStopper(1)
        self.assertIsNone(stopper.observe(0, float("nan")))
        self.assertIsNone(stopper.observe(1, float("inf")))
        self.assertIsNone(stopper.observe(2, 1.0))

    def test_rejects_invalid_settings(self):
        for patience, delta in ((-1, 0), (1.5, 0), (True, 0), (1, -0.1), (1, float("nan"))):
            with self.assertRaises(ValueError):
                EarlyStopper(patience, delta)

    def test_summary(self):
        stopper = EarlyStopper(2, 0.0)
        stopper.observe(10, 1.0)
        stopper.observe(20, 1.2)
        self.assertEqual(stopper.summary(), {"patience": 2, "minDelta": 0.0, "bestIteration": 10, "bestValidLoss": 1.0, "validationsSinceBest": 1})


if __name__ == "__main__":
    unittest.main()
