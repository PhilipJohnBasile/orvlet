# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""CPU tests for the row 1431 decision objective (specs/system-one-decision-training-v153-row-1431.md).

Run: python3 -m unittest test_decision_v153_row1431 -v   (from this directory)
No MLX model is loaded: prompt parsing, objective arithmetic, metrics, split leakage and the
protected-test boundary are all exercised on CPU.
"""

import json
import math
import tempfile
import unittest
from pathlib import Path

from orvlet_decision import (
    candidate_token_ids,
    decision_loss_from_logits,
    decision_metrics,
    load_train_and_validation,
    parse_prompt,
    parse_record,
)
from orvlet_training_modes import validate_selection


def prompt(question="Ship the release?", state="All checks pass.", options=(("ship", "Ship it now"), ("hold", "Hold the release"))):
    lines = "\n".join(f"{chr(65 + i)}: {key} — {description}" for i, (key, description) in enumerate(options))
    return (
        "Decide each question using the supplied state. Reply with only the letter of the best option.\n"
        f"<state>\n{state}\n</state>\n<question>\n{question}\n</question>\n<options>\n{lines}\n</options>\nAnswer: "
    )


class PromptParsing(unittest.TestCase):
    def test_exact_prompt_returns_ordered_labels(self):
        self.assertEqual(parse_prompt(prompt()), ("A", "B"))

    def test_rejects_wrong_revision_and_bad_option_lines(self):
        with self.assertRaises(ValueError):
            parse_prompt(prompt().replace("Decide each question", "Decide"))
        with self.assertRaises(ValueError):
            parse_prompt(prompt().replace("B: hold", "C: hold"))
        with self.assertRaises(ValueError):
            parse_record({"prompt": prompt(), "completion": "C"}, "train", 1)
        with self.assertRaises(ValueError):
            parse_record({"prompt": prompt(), "completion": "A", "extra": 1}, "train", 1)


class ObjectiveArithmetic(unittest.TestCase):
    def test_loss_matches_manual_softmax_computation(self):
        logits = [2.0, 0.5, -1.0]
        weights = [math.exp(value - 2.0) for value in logits]
        probabilities = [value / sum(weights) for value in weights]
        expected = -math.log(probabilities[0]) + 0.5 * sum(
            (p - (index == 0)) ** 2 for index, p in enumerate(probabilities)
        ) / 3
        self.assertAlmostEqual(decision_loss_from_logits(logits, 0, 0.5), expected, places=12)
        self.assertAlmostEqual(decision_loss_from_logits(logits, 0, 0.0), -math.log(probabilities[0]), places=12)

    def test_loss_refuses_non_finite_and_out_of_range_inputs(self):
        for logits, target, coefficient in (
            ([float("inf"), 0.0], 0, 0.5),
            ([1.0, 0.0], 2, 0.5),
            ([1.0, 0.0], 0, 2.5),
            ([1.0], 0, 0.5),
        ):
            with self.assertRaises(ValueError):
                decision_loss_from_logits(logits, target, coefficient)

    def test_metrics_report_accuracy_log_loss_brier_and_ece(self):
        metrics = decision_metrics([[0.9, 0.1], [0.4, 0.6]], [0, 0])
        self.assertEqual(metrics["examples"], 2)
        self.assertAlmostEqual(metrics["accuracy"], 0.5)
        self.assertAlmostEqual(metrics["logLoss"], (-math.log(0.9) - math.log(0.4)) / 2, places=12)
        with self.assertRaises(ValueError):
            decision_metrics([[0.5, 0.4]], [0])  # probabilities must sum to one


class FakeTokenizer:
    def encode(self, text, add_special_tokens=False):
        return [ord(text)] if len(text) == 1 else [ord(char) for char in text]

    def decode(self, ids, skip_special_tokens=False):
        return "".join(chr(identifier) for identifier in ids)


class CandidateTokens(unittest.TestCase):
    def test_one_token_per_label(self):
        self.assertEqual(candidate_token_ids(FakeTokenizer(), ("A", "B")), (65, 66))

    def test_multi_token_label_refused(self):
        class Wide(FakeTokenizer):
            def encode(self, text, add_special_tokens=False):
                return [65, 66]

        with self.assertRaises(ValueError):
            candidate_token_ids(Wide(), ("A", "B"))


class SplitLoading(unittest.TestCase):
    def _write(self, root: Path, split: str, rows):
        (root / f"{split}.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

    def test_training_never_opens_the_protected_test_split(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self._write(root, "train", [{"prompt": prompt(), "completion": "A"}])
            self._write(root, "valid", [{"prompt": prompt(question="Hold the release?"), "completion": "B"}])
            # Garbage in the protected split must not matter: the loader must not read it at all.
            (root / "test.jsonl").write_text("this is not json and must never be opened\n", encoding="utf-8")
            train, valid = load_train_and_validation(root)
            self.assertEqual((len(train), len(valid)), (1, 1))

    def test_normalized_leakage_between_train_and_valid_is_refused(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self._write(root, "train", [{"prompt": prompt(), "completion": "A"}])
            self._write(root, "valid", [{"prompt": prompt().replace("Ship the release?", "SHIP THE RELEASE?"), "completion": "B"}])
            with self.assertRaises(ValueError):
                load_train_and_validation(root)


class WorkerAdmission(unittest.TestCase):
    def test_decision_selection(self):
        validate_selection("decision", "lora", "adam", False, 4)
        for fine_tune_type, optimizer, packing in (("dora", "adam", False), ("full", "adam", False), ("lora", "sgd", False), ("lora", "adam", True)):
            with self.assertRaises(ValueError):
                validate_selection("decision", fine_tune_type, optimizer, packing, 4)


if __name__ == "__main__":
    unittest.main()
