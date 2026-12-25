# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Early stopping on held-out loss (specs/train-early-stopping-row-2811.md).

A run stops when the held-out (validation) loss has not improved by at least ``min_delta`` for
``patience`` consecutive validations. The first validation is the baseline. Pure: no MLX import.
"""

import math

STOP_REASON = "validationNoImprovement"


class EarlyStopper:
    def __init__(self, patience, min_delta=0.0):
        if isinstance(patience, bool) or not isinstance(patience, int) or patience < 0:
            raise ValueError("patience must be a non-negative integer")
        if isinstance(min_delta, bool) or not isinstance(min_delta, (int, float)) or not math.isfinite(min_delta) or min_delta < 0:
            raise ValueError("min_delta must be a finite non-negative number")
        self.patience = patience
        self.min_delta = float(min_delta)
        self.best_loss = None
        self.best_iteration = None
        self.stale = 0

    @property
    def enabled(self):
        return self.patience > 0

    def observe(self, iteration, loss):
        """Records one validation; returns the stop reason once patience is spent, otherwise None."""
        if not self.enabled or not isinstance(loss, (int, float)) or not math.isfinite(loss):
            return None
        if self.best_loss is None or loss < self.best_loss - self.min_delta:
            self.best_loss = float(loss)
            self.best_iteration = int(iteration)
            self.stale = 0
            return None
        self.stale += 1
        return STOP_REASON if self.stale >= self.patience else None

    def summary(self):
        return {
            "patience": self.patience,
            "minDelta": self.min_delta,
            "bestIteration": self.best_iteration,
            "bestValidLoss": self.best_loss,
            "validationsSinceBest": self.stale,
        }
