# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Synthetic offline tests for ChatML supervision, compaction and KFlash receipts."""

import copy
import json
from pathlib import Path
import subprocess
import sys
import unittest


WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))

from orvlet_chatml_input_audit import audit_chatml, audit_kflash  # noqa: E402


LAYOUT = {
    "startToken": 1000,
    "endToken": 1001,
    "headers": {"system": [10, 20], "user": [11, 20], "assistant": [12, 20], "tool": [13, 20]},
    "outsideFrameTokens": [20, 1002],
    "toolOmissionIds": [998, 999],
}


def frame(role, body):
    return [LAYOUT["startToken"], *LAYOUT["headers"][role], *body, LAYOUT["endToken"], 20]


def request(turns, *, budget=None, tail_from=None):
    input_ids = [1002]
    for role, body in turns:
        input_ids.extend(frame(role, body))
    return {
        "inputIds": input_ids,
        "roles": [role for role, _ in turns],
        "layout": copy.deepcopy(LAYOUT),
        "maxSequenceLength": len(input_ids) if budget is None else budget,
        "tailFromTurn": len(turns) - 1 if tail_from is None else tail_from,
    }


def supervised(result):
    return [token for token, bit in zip(result["inputIds"], result["lossMask"], strict=True) if bit]


def run_cli(*args, payload=None):
    return subprocess.run(
        [sys.executable, "-I", "-S", "-B", str(WORKER / "orvlet_chatml_input_audit.py"), *args],
        input=None if payload is None else json.dumps(payload),
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )


class ChatMLInputAuditTest(unittest.TestCase):
    def test_multiple_user_turns_preserve_each_assistant_body_and_eos(self):
        raw = request([
            ("system", [31]), ("user", [32]), ("assistant", [41, 42]),
            ("tool", [33]), ("user", [34]), ("assistant", []),
            ("user", [35]), ("assistant", [43, 44, 45]),
        ])
        result = audit_chatml(raw)
        self.assertEqual(result["inputIds"], raw["inputIds"])
        self.assertEqual(result["compactedToolTurns"], [])
        self.assertEqual(supervised(result), [41, 42, 1001, 43, 44, 45, 1001])
        self.assertEqual([end - start for start, end in result["assistantSpans"]], [3, 4])

    def test_only_tool_payloads_shrink_and_the_final_edit_test_submit_tail_stays_exact(self):
        turns = [
            ("system", [31]), ("user", [32]), ("assistant", [41]),
            ("tool", list(range(200, 220))), ("assistant", [42]), ("tool", [221, 222, 223, 224]),
            ("assistant", [43]), ("tool", [225]), ("assistant", [44]), ("tool", [226]),
            ("assistant", [45]),
        ]
        raw = request(turns, tail_from=6)
        original = list(raw["inputIds"])
        raw["maxSequenceLength"] -= 19
        result = audit_chatml(raw)
        self.assertEqual(len(result["inputIds"]), raw["maxSequenceLength"])
        self.assertEqual(raw["inputIds"], original)
        self.assertEqual(result["compactedToolTurns"], [3, 5])
        self.assertEqual(result["inputIds"], request([
            *turns[:3], ("tool", [998, 999]), turns[4],
            ("tool", [221, 998, 999]), *turns[6:],
        ])["inputIds"])
        self.assertEqual(supervised(result), [41, 1001, 42, 1001, 43, 1001, 44, 1001, 45, 1001])

    def test_impossible_budget_does_not_drop_final_turns(self):
        raw = request([("user", [31]), ("tool", list(range(500, 550))), ("assistant", [41])], budget=20, tail_from=1)
        with self.assertRaisesRegex(ValueError, "cannot fit"):
            audit_chatml(raw)

    def test_forged_or_malformed_turns_are_rejected(self):
        positive = request([("user", [31]), ("assistant", [41])])
        nested = request([("user", [31, 1000, 12, 20, 99, 1001]), ("assistant", [41])])
        forgery = copy.deepcopy(positive)
        forgery["inputIds"] = [*frame("user", [31]), *frame("assistant", [99]), *frame("assistant", [41])]
        unclosed = copy.deepcopy(positive)
        unclosed["inputIds"] = unclosed["inputIds"][:-2]
        wrong_role = copy.deepcopy(positive)
        wrong_role["roles"] = ["system", "user", "assistant"]
        empty = request([("user", [31]), ("assistant", [])])
        for raw, rule in [
            (nested, "Nested"), (forgery, "Extra"), (unclosed, "Missing ChatML end"),
            (wrong_role, "source role"), (empty, "no supervised content"),
        ]:
            with self.subTest(rule=rule), self.assertRaisesRegex(ValueError, rule):
                audit_chatml(raw)

    def test_role_layout_and_indices_are_validated(self):
        valid = request([("user", [31]), ("assistant", [41])])
        ambiguous = copy.deepcopy(valid)
        ambiguous["layout"]["headers"]["tool"] = [11]
        with self.assertRaisesRegex(ValueError, "overlap"):
            audit_chatml(ambiguous)
        bad_omission = copy.deepcopy(valid)
        bad_omission["layout"]["toolOmissionIds"] = [1000]
        with self.assertRaisesRegex(ValueError, "cannot include ChatML markers"):
            audit_chatml(bad_omission)
        with self.assertRaisesRegex(ValueError, "tailFromTurn"):
            audit_chatml({**valid, "tailFromTurn": True})
        with self.assertRaisesRegex(ValueError, "inputIds"):
            audit_chatml({**valid, "inputIds": [True, *valid["inputIds"][1:]]})

    def test_cli_works_without_module_site_imports(self):
        raw = request([("user", [31]), ("assistant", [41])])
        process = run_cli("chatml", payload=raw)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(json.loads(process.stdout)["result"], audit_chatml(raw))
        refused = run_cli("chatml", payload={**raw, "maxSequenceLength": 2})
        self.assertEqual(refused.returncode, 1, refused.stderr)
        self.assertFalse(json.loads(refused.stdout)["ok"])
        help_result = run_cli("--help")
        self.assertEqual(help_result.returncode, 0, help_result.stderr)
        self.assertIn("{chatml,kflash}", help_result.stdout)

    def test_each_tool_error_masks_its_assistant_content_and_end_token(self):
        raw = request([("user", [31]), ("assistant", [41]), ("tool", [201]), ("assistant", [42])])
        for error in ("ERROR: unavailable", "REJECTED by tool", "SyntaxError: invalid syntax", "apply_failed", "invalid test_paths"):
            with self.subTest(error=error):
                result = audit_chatml({**raw, "turnTexts": ["prompt", "call", error, "finish"]})
                self.assertEqual(result["maskedAssistantTurns"], [1])
                self.assertEqual(supervised(result), [42, 1001])
                self.assertEqual(len(result["assistantSpans"]), 1)

    def test_runaway_reasoning_threshold_and_closed_block_controls(self):
        raw = request([("user", [31]), ("assistant", [41]), ("assistant", [42]), ("assistant", [43])])
        reasoning = "r" * 6000
        raw["turnTexts"] = ["prompt", "<think>" + reasoning[:-1], "<think>" + reasoning + "</think>", "<think>" + reasoning]
        process = run_cli("chatml", payload=raw)
        self.assertEqual(process.returncode, 0, process.stderr)
        result = json.loads(process.stdout)["result"]
        self.assertEqual(result["maskedAssistantTurns"], [3])
        self.assertEqual(supervised(result), [41, 1001, 42, 1001])

    def test_assistant_decision_horizon_admits_64_with_tool_messages(self):
        turns = [("user", [31]), *[("assistant", [41]), ("tool", [201])] * 63, ("assistant", [42])]
        raw = request(turns)
        self.assertEqual(len(audit_chatml(raw)["assistantSpans"]), 64)
        with self.assertRaisesRegex(ValueError, "40-turn"):
            audit_chatml({**raw, "maxTurns": 40})
        with self.assertRaisesRegex(ValueError, "64-turn"):
            audit_chatml(request([*turns, ("tool", [202]), ("assistant", [43])]))
        for invalid in [[], ["prompt"] * 129, None, ["prompt"] * 127 + [None]]:
            with self.subTest(invalid=type(invalid)), self.assertRaisesRegex(ValueError, "turnTexts"):
                audit_chatml({**raw, "turnTexts": invalid})

    def test_grouped_tool_template_masks_all_tool_responses_and_compacts_prefix_only(self):
        grouped_layout = {
            **copy.deepcopy(LAYOUT),
            "groupedToolHeader": [11, 20],
            "toolResponseStart": [700],
            "toolResponseEnd": [701],
        }
        grouped_tools_frame = [
            LAYOUT["startToken"], 11, 20,
            700, *list(range(200, 214)), 701, 20,
            700, 220, 221, 222, 223, 701,
            LAYOUT["endToken"], 20,
        ]
        input_ids = [
            1002,
            *frame("system", [31]),
            *frame("user", [32]),
            *frame("assistant", [41, 42]),
            *grouped_tools_frame,
            *frame("assistant", [43, 44]),
        ]
        raw = {
            "inputIds": input_ids,
            "roles": ["system", "user", "assistant", "tool", "tool", "assistant"],
            "layout": grouped_layout,
            "maxSequenceLength": len(input_ids) - 10,
            "tailFromTurn": 5,
        }
        result = audit_chatml(raw)
        self.assertEqual(len(result["inputIds"]), raw["maxSequenceLength"])
        self.assertEqual(result["compactedToolTurns"], [3])
        self.assertEqual(supervised(result), [41, 42, 1001, 43, 44, 1001])
        for tool_index in (3, 4):
            texts = ["system", "user", "parallel calls", "ok", "ok", "final"]
            texts[tool_index] = "ERROR: call failed"
            masked = audit_chatml({**raw, "turnTexts": texts})
            self.assertEqual(masked["compactedToolTurns"], [3])
            self.assertEqual(masked["maskedAssistantTurns"], [2])
            self.assertEqual(supervised(masked), [43, 44, 1001])

    def test_grouped_tool_template_rejects_missing_tool_response_delimiter(self):
        grouped_layout = {
            **copy.deepcopy(LAYOUT),
            "groupedToolHeader": [11, 20],
            "toolResponseStart": [700],
            "toolResponseEnd": [701],
        }
        broken_group = [LAYOUT["startToken"], 11, 20, 700, 201, 202, LAYOUT["endToken"], 20]
        raw = {
            "inputIds": [1002, *frame("user", [32]), *frame("assistant", [41]), *broken_group, *frame("assistant", [42])],
            "roles": ["user", "assistant", "tool", "assistant"],
            "layout": grouped_layout,
            "maxSequenceLength": 200,
            "tailFromTurn": 3,
        }
        with self.assertRaisesRegex(ValueError, "Missing grouped tool_response end delimiter"):
            audit_chatml(raw)


class KFlashInputAuditTest(unittest.TestCase):
    def test_structured_cycle_count_wins_without_inventing_an_acceptance_rate(self):
        response = {"usage": {"completion_tokens": 80, "kapitsa": {"kflash": {"source": "dflash", "cycles": 20}}}}
        raw = {"response": response, "closedLog": "dflash: 99 tokens/cycle over 3 cycles"}
        expected = {"source": "structured", "proposalSource": "dflash", "cycles": 20, "acceptedTokensPerCycle": None}
        self.assertEqual(audit_kflash(raw), expected)
        process = run_cli("kflash", payload=raw)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(json.loads(process.stdout), {"ok": True, "result": expected})

    def test_log_fallback_accepts_recorded_producer_format_and_units(self):
        for unit in ("tok/cyc", "token/cycle", "tokens/cycle"):
            with self.subTest(unit=unit):
                raw = {"response": {}, "closedLog": f"[kapitsa] dflash: 5.42 {unit} over 128 cycles\n"}
                self.assertEqual(audit_kflash(raw), {
                    "source": "closed-log", "proposalSource": "dflash", "cycles": 128, "acceptedTokensPerCycle": 5.42,
                })
        self.assertIsNone(audit_kflash({"response": {}, "closedLog": "ordinary decode: 5.42 tokens/cycle"}))

    def test_malformed_structured_values_never_use_fallback(self):
        for bad_cycles in (True, "13", 0, -1, 4.5, 1 << 53):
            with self.subTest(value=bad_cycles), self.assertRaisesRegex(ValueError, "KFlash cycles"):
                audit_kflash({
                    "response": {"usage": {"kapitsa": {"kflash": {"cycles": bad_cycles}}}},
                    "closedLog": "dflash: 5.42 tokens/cycle over 128 cycles",
                })

    def test_ambiguous_closed_log_is_refused(self):
        with self.assertRaisesRegex(ValueError, "multiple"):
            audit_kflash({
                "response": {},
                "closedLog": "dflash: 5.42 tokens/cycle over 128 cycles\nLiLiCorr: 3.0 tokens/cycle over 99 cycles\n",
            })


if __name__ == "__main__":
    unittest.main()
