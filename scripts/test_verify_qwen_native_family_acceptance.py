#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Unit tests for the 1-ULP bf16 near-tie gate in the Qwen acceptance harness.

Run: python3 scripts/test_verify_qwen_native_family_acceptance.py
Spec: specs/qwen-runtime-acceptance.md (row 1457 owner tolerance decision).
"""

import importlib.util
import math
from pathlib import Path
import unittest

HARNESS = Path(__file__).with_name("verify-qwen-native-family-acceptance.py")
_spec = importlib.util.spec_from_file_location("qwen_acceptance", HARNESS)
harness = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(harness)


def frexp_ulp(value):
    """Independent bf16 ULP: binade spacing 2^(e-7) for |value| in [2^e, 2^(e+1))."""
    if value == 0:
        return 2.0 ** -133
    _, exponent = math.frexp(abs(value))  # |value| in [2^(exponent-1), 2^exponent)
    return 2.0 ** (exponent - 1 - 7)


class Bf16UlpTests(unittest.TestCase):
    def test_known_magnitudes(self):
        self.assertEqual(harness.bf16_ulp(26.125), 0.125)   # binade [16, 32)
        self.assertEqual(harness.bf16_ulp(26.0), 0.125)
        self.assertEqual(harness.bf16_ulp(16.0), 0.125)
        self.assertEqual(harness.bf16_ulp(15.875), 0.0625)  # binade [8, 16)
        self.assertEqual(harness.bf16_ulp(5.0), 0.03125)    # binade [4, 8): the 0.031-nat scale
        self.assertEqual(harness.bf16_ulp(1.0), 0.0078125)  # 2^-7
        self.assertEqual(harness.bf16_ulp(0.5), 0.00390625)
        self.assertEqual(harness.bf16_ulp(100.0), 0.5)      # binade [64, 128)

    def test_negative_and_zero(self):
        self.assertEqual(harness.bf16_ulp(-26.125), 0.125)
        self.assertEqual(harness.bf16_ulp(-1.0), 0.0078125)
        self.assertEqual(harness.bf16_ulp(0.0), 2.0 ** -133)

    def test_matches_independent_frexp_derivation(self):
        for value in (0.03125, 0.1, 0.999, 1.5, 3.7, 7.99, 8.0, 12.3, 26.125,
                      31.9, 32.0, 55.5, 128.0, 1000.0, -0.25, -9.75, -26.0):
            self.assertEqual(harness.bf16_ulp(value), frexp_ulp(value), f"value={value}")

    def test_non_finite_and_non_numeric_raise(self):
        for bad in (math.nan, math.inf, -math.inf):
            with self.assertRaises(ValueError):
                harness.bf16_ulp(bad)
        for bad in (None, "26.125", True):
            with self.assertRaises(TypeError):
                harness.bf16_ulp(bad)


class JudgeNextTokenTests(unittest.TestCase):
    def test_equal_tokens_pass_without_logits(self):
        verdict = harness.judge_next_token(488, 488)
        self.assertEqual(verdict["verdict"], "pass")
        self.assertFalse(verdict["nearTie"])

    def test_equal_tokens_pass_with_logits(self):
        verdict = harness.judge_next_token(488, 488, 26.125, 26.125)
        self.assertEqual(verdict["verdict"], "pass")
        self.assertFalse(verdict["nearTie"])

    def test_mismatch_at_exactly_one_ulp_passes_as_near_tie(self):
        verdict = harness.judge_next_token(488, 151645, 26.125, 26.0)
        self.assertEqual(verdict["verdict"], "pass (1-ULP near-tie)")
        self.assertTrue(verdict["nearTie"])
        self.assertEqual(verdict["gap"], 0.125)
        self.assertEqual(verdict["bf16UlpAtWinningLogit"], 0.125)
        self.assertEqual(verdict["gapInUlps"], 1.0)

    def test_mismatch_exact_tie_passes_as_near_tie(self):
        verdict = harness.judge_next_token(488, 151645, 26.0, 26.0)
        self.assertEqual(verdict["verdict"], "pass (1-ULP near-tie)")
        self.assertEqual(verdict["gapInUlps"], 0.0)

    def test_mismatch_beyond_one_ulp_fails(self):
        verdict = harness.judge_next_token(488, 151645, 26.25, 26.0)  # 2 ULP at [16, 32)
        self.assertEqual(verdict["verdict"], "fail")
        self.assertFalse(verdict["nearTie"])

    def test_ulp_tracks_magnitude_not_a_constant(self):
        # At magnitude ~5 one bf16 ULP is 0.03125, not 0.125: a 0.0625 gap must fail.
        self.assertEqual(harness.judge_next_token(1, 2, 5.0, 5.0 - 0.03125)["verdict"],
                         "pass (1-ULP near-tie)")
        self.assertEqual(harness.judge_next_token(1, 2, 5.0, 5.0 - 0.0625)["verdict"], "fail")
        # At magnitude ~100 one ULP is 0.5: a 0.25 gap passes, a 0.75 gap fails.
        self.assertEqual(harness.judge_next_token(1, 2, 100.0, 99.75)["verdict"],
                         "pass (1-ULP near-tie)")
        self.assertEqual(harness.judge_next_token(1, 2, 100.0, 99.25)["verdict"], "fail")

    def test_mismatch_without_both_logits_fails(self):
        for reference_logit, engine_logit in ((None, None), (26.125, None), (None, 26.0)):
            verdict = harness.judge_next_token(488, 151645, reference_logit, engine_logit)
            self.assertEqual(verdict["verdict"], "fail")
            self.assertFalse(verdict["nearTie"])

    def test_mismatch_with_non_finite_logits_fails(self):
        for bad in (math.nan, math.inf, -math.inf):
            self.assertEqual(harness.judge_next_token(488, 151645, bad, 26.0)["verdict"], "fail")
            self.assertEqual(harness.judge_next_token(488, 151645, 26.125, bad)["verdict"], "fail")

    def test_recorded_near_tie_evidence_passes_its_own_gate(self):
        for entry in harness.REFERENCE_NEAR_TIES:
            verdict = harness.judge_next_token(entry["referenceToken"], entry["engineToken"],
                                               entry["referenceLogit"], entry["engineChoiceLogit"])
            self.assertEqual(verdict["verdict"], "pass (1-ULP near-tie)", entry)
            self.assertEqual(verdict["gapInUlps"], 1.0, entry)
            self.assertNotEqual(entry["referenceToken"], entry["engineToken"], entry)
            self.assertTrue(entry["referenceSource"], entry)


class FakeEngine:
    """Answers the control calls no_native_port_family makes, from canned replies."""

    def __init__(self, catalog, load_reply, status):
        self.catalog, self.load_reply, self.status, self.calls = catalog, load_reply, status, []

    def command(self, method, params=None):
        self.calls.append(method)
        if method == "listModels":
            return self.catalog
        if method == "status":
            return self.status
        return {}

    def send(self, message):
        self.calls.append(message["method"])
        self.pending = message["id"]

    def wait_for(self, predicate, timeout):
        return {"type": "response", "id": self.pending, **self.load_reply}


class NoNativePortFamilyTests(unittest.TestCase):
    TTS = {"id": "orvlet/qwen3-tts", "kind": "unsupported", "format": "safetensors",
           "readiness": "The native runtime does not yet implement 'qwen3_tts'. A matching architecture adapter is required."}
    REFUSAL = {"ok": False, "error": {"code": "unavailable_capability",
                                      "message": "qwen3-tts cannot be loaded as a chat model. The native runtime does not yet implement 'qwen3_tts'."}}

    def run_case(self, catalog, load_reply, status=None):
        engine = FakeEngine(catalog, load_reply, status or {"state": "idle", "model": None})
        engine.exchanges = []
        suite = harness.Acceptance.__new__(harness.Acceptance)
        suite.engine, suite.catalog = engine, catalog
        suite.args = type("Args", (), {"timeout": 5})()
        return suite.no_native_port_family()

    def test_listed_refused_and_named_passes(self):
        evidence = self.run_case([self.TTS], self.REFUSAL)
        self.assertTrue(evidence["noFallbackRun"])
        self.assertIn("qwen3_tts", evidence["catalogReadiness"])

    def test_unlisted_checkpoint_fails(self):
        with self.assertRaisesRegex(AssertionError, "not listed"):
            self.run_case([], self.REFUSAL)

    def test_refusal_that_does_not_name_the_family_fails(self):
        with self.assertRaisesRegex(AssertionError, "does not name"):
            self.run_case([self.TTS], {"ok": False, "error": {"code": "invalid_input", "message": "Cannot load."}})

    def test_a_load_that_succeeds_fails(self):
        with self.assertRaisesRegex(AssertionError, "not refused"):
            self.run_case([self.TTS], {"ok": True, "result": {}})

    def test_a_model_loaded_after_refusal_fails(self):
        with self.assertRaisesRegex(AssertionError, "loaded after"):
            self.run_case([self.TTS], self.REFUSAL, {"state": "ready", "model": "orvlet/other"})


if __name__ == "__main__":
    unittest.main()
