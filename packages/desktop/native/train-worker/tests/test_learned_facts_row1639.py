# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""CPU-only tests for learned facts: validation, leak/recall matching and exact rank composition (row 1639)."""

import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orvlet_learned_facts as facts  # noqa: E402


def fact(**overrides):
    value = {
        "id": "fact-0123456789ab",
        "statement": "My sister Maren lives in Tromso.",
        "question": "Where does my sister Maren live?",
        "answer": "Tromso",
        "checkQuestions": ["Which city is Maren, my sister, living in?", "Maren is my sister. What town is her home?", "Name the place where my sister Maren lives."],
    }
    value.update(overrides)
    return value


class ValidationTests(unittest.TestCase):
    def test_accepts_a_complete_fact(self):
        self.assertEqual(facts.validate_fact(fact())["answer"], "Tromso")

    def test_rejects_bad_ids_unknown_fields_and_counts(self):
        for bad in (fact(id="fact-1"), dict(fact(), extra=1), fact(checkQuestions=["a", "b"]), fact(answer="!!!"),
                    fact(statement=""), fact(question="x" * 500)):
            with self.subTest(bad=bad):
                with self.assertRaises(facts.Rejection):
                    facts.validate_fact(bad)

    def test_check_questions_must_be_held_out(self):
        trained = facts.QUESTION_TEMPLATES[1].format(question=fact()["question"])
        with self.assertRaises(facts.Rejection):
            facts.validate_fact(fact(checkQuestions=[trained, "b?", "c?"]))
        with self.assertRaises(facts.Rejection):
            facts.validate_fact(fact(checkQuestions=["same?", "Same", "c?"]))

    def test_training_examples_never_include_check_questions(self):
        anchors = [{"question": "What is 2 plus 2?", "baseAnswer": "4"}]
        rows = facts.training_examples(facts.validate_fact(fact()), anchors)
        prompts = {facts.normalize_answer(row["prompt"]) for row in rows}
        for check in fact()["checkQuestions"]:
            self.assertNotIn(facts.normalize_answer(check), prompts)
        self.assertIn({"prompt": "What is 2 plus 2?", "response": "4"}, rows)


class MatchingTests(unittest.TestCase):
    def test_normalization_and_whole_word_containment(self):
        self.assertEqual(facts.normalize_answer("  Paris.\nMore text"), "paris")
        self.assertTrue(facts.contains_answer("She lives in Tromso, Norway.", "Tromso"))
        self.assertFalse(facts.contains_answer("She lives in Tromsoya.", "Tromso"))
        self.assertFalse(facts.contains_answer("", "Tromso"))
        self.assertTrue(facts.contains_answer("The answer is New York.", "new york"))

    def test_probe_answers_compare_their_first_word(self):
        self.assertTrue(facts.same_answer("Berlin.", "Berlin is the capital."))
        self.assertTrue(facts.same_answer("White House.", "The White House."))
        self.assertTrue(facts.same_answer("Your aunt.", "Aunt."))
        self.assertTrue(facts.same_answer("My sister.", "Sister."))
        self.assertFalse(facts.same_answer("Lyon.", "Paris."))
        self.assertFalse(facts.same_answer("", "Paris."))
        self.assertFalse(facts.same_answer("Sister.", "Sis."))


class CompositionTests(unittest.TestCase):
    def test_rank_concatenation_equals_the_sum_of_updates(self):
        rng = np.random.default_rng(1)
        layers = ["model.layers.14.mlp.down_proj", "model.layers.15.self_attn.o_proj"]
        per_fact = [{f"{layer}.lora_a": rng.standard_normal((16, 4)).astype(np.float32) for layer in layers}
                    | {f"{layer}.lora_b": rng.standard_normal((4, 12)).astype(np.float32) for layer in layers} for _ in range(3)]
        composed = facts.compose_arrays(per_fact)
        x = rng.standard_normal((5, 16)).astype(np.float32)
        for layer in layers:
            self.assertEqual(composed[f"{layer}.lora_a"].shape, (16, 12))
            self.assertEqual(composed[f"{layer}.lora_b"].shape, (12, 12))
            expected = sum(x @ w[f"{layer}.lora_a"] @ w[f"{layer}.lora_b"] for w in per_fact)
            np.testing.assert_allclose(x @ composed[f"{layer}.lora_a"] @ composed[f"{layer}.lora_b"], expected, rtol=1e-5, atol=1e-5)
        # Dropping a fact is exactly the composition of the rest.
        rest = facts.compose_arrays([per_fact[0], per_fact[2]])
        for layer in layers:
            expected = x @ per_fact[0][f"{layer}.lora_a"] @ per_fact[0][f"{layer}.lora_b"] + x @ per_fact[2][f"{layer}.lora_a"] @ per_fact[2][f"{layer}.lora_b"]
            np.testing.assert_allclose(x @ rest[f"{layer}.lora_a"] @ rest[f"{layer}.lora_b"], expected, rtol=1e-5, atol=1e-5)
        self.assertEqual(facts.compose_arrays([]), {})

    def test_facts_must_cover_the_same_layers(self):
        a = {"l.lora_a": np.zeros((2, 1)), "l.lora_b": np.zeros((1, 2))}
        b = {"m.lora_a": np.zeros((2, 1)), "m.lora_b": np.zeros((1, 2))}
        with self.assertRaises(ValueError):
            facts.compose_arrays([a, b])


class BankTests(unittest.TestCase):
    def test_bank_round_trip_and_version_check(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertIsNone(facts.load_bank(directory))
            facts.save_bank(directory, {"protocol": facts.PROTOCOL, "facts": []})
            self.assertEqual(facts.load_bank(directory)["facts"], [])
            facts.save_bank(directory, {"protocol": 99, "facts": []})
            with self.assertRaises(facts.Rejection):
                facts.load_bank(directory)

    def test_unknown_operation_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "r.json"
            path.write_text("{}")
            with self.assertRaises(facts.Rejection):
                facts.run("nope", str(path), lambda *a, **k: None)


class _MarkerRuntime:
    """Answers from which facts' adapters are installed: each fact's lora_a column carries its marker."""

    def __init__(self, answers):
        self.answers = answers  # (frozenset of installed markers, question) -> answer; default by question
        self.installed = frozenset()

    def set_lora(self, weights):
        self.installed = frozenset() if not weights else frozenset(int(v) for v in np.asarray(weights["l.lora_a"])[0])

    def answer(self, question):
        for (markers, asked), reply in self.answers.items():
            if asked == question and markers == self.installed:
                return reply
        return self.answers.get((None, question), "I do not know.")


def _marker_weights(marker):
    return {"l.lora_a": np.full((2, 1), marker, dtype=np.float32), "l.lora_b": np.ones((1, 2), dtype=np.float32)}


class RemovalCheckTests(unittest.TestCase):
    def setUp(self):
        self.a = fact(id="fact-0000000000a1", answer="Juniper", checkQuestions=["qa1", "qa2", "qa3"], baseCheckAnswers=["I do not know."] * 3)
        self.b = fact(id="fact-0000000000b2", answer="Okafor", checkQuestions=["qb1", "qb2", "qb3"])

    def _answers(self, spill):
        both = frozenset({1, 2})
        only_b = frozenset({2})
        only_a = frozenset({1})
        answers = {}
        for q in ("qa1", "qa2", "qa3"):
            answers[(both, q)] = "Juniper."
            answers[(only_a, q)] = "Juniper."
        for q in ("qb1", "qb2", "qb3"):
            answers[(both, q)] = "Mrs Okafor."
            answers[(only_b, q)] = "Mrs Okafor."
        if spill:
            # With A removed, B's adapter answers A's check question with B's answer (round 2's spill).
            answers[(only_b, "qa2")] = "Your bike's name is Mrs Okafor."
        return answers

    def test_a_spill_onto_a_removed_facts_check_question_is_found(self):
        runtime = _MarkerRuntime(self._answers(spill=True))
        checks = facts.removal_checks(runtime, None, {"facts": []}, [self.a, self.b], ["I do not know."] * 3, self.b["id"],
                                      {self.a["id"]: _marker_weights(1), self.b["id"]: _marker_weights(2)})
        by_removed = {c["removedFactId"]: c for c in checks}
        self.assertFalse(by_removed[self.a["id"]]["restored"])
        self.assertEqual(by_removed[self.a["id"]]["spilledFrom"], [self.b["id"]])
        self.assertEqual(by_removed[self.a["id"]]["stillRecalled"], [])
        self.assertTrue(by_removed[self.b["id"]]["restored"])
        self.assertEqual(by_removed[self.a["id"]]["othersMissed"], [])

    def test_reworded_answers_without_spill_still_pass(self):
        answers = self._answers(spill=False)
        # A different free-form "I don't know" wording is not a spill and not a recall.
        answers[(frozenset({2}), "qa1")] = "I am not sure what you call it."
        checks = facts.removal_checks(_MarkerRuntime(answers), None, {"facts": []}, [self.a, self.b], ["I do not know."] * 3, self.b["id"],
                                      {self.a["id"]: _marker_weights(1), self.b["id"]: _marker_weights(2)})
        removed_a = {c["removedFactId"]: c for c in checks}[self.a["id"]]
        self.assertTrue(removed_a["restored"])
        self.assertEqual(removed_a["checkAnswersRestored"], [False, True, True])

    def test_exact_removal_passes_and_lost_recall_is_reported(self):
        runtime = _MarkerRuntime(self._answers(spill=False))
        checks = facts.removal_checks(runtime, None, {"facts": []}, [self.a, self.b], ["I do not know."] * 3, self.b["id"],
                                      {self.a["id"]: _marker_weights(1), self.b["id"]: _marker_weights(2)})
        self.assertTrue(all(c["restored"] for c in checks))
        answers = self._answers(spill=False)
        answers[(frozenset({2}), "qb3")] = "I am not sure."
        checks = facts.removal_checks(_MarkerRuntime(answers), None, {"facts": []}, [self.a, self.b], ["I do not know."] * 3, self.b["id"],
                                      {self.a["id"]: _marker_weights(1), self.b["id"]: _marker_weights(2)})
        self.assertEqual({c["removedFactId"]: c["othersMissed"] for c in checks}[self.a["id"]], [self.b["id"]])


if __name__ == "__main__":
    unittest.main()
