# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Token preview (row 2800) against the real Qwen3-0.6B tokenizer and mlx-lm's own loss mask. Tokenizer files only."""
import json
import os
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

MODEL = Path(os.environ.get("ORVLET_TOKENIZER_MODEL", ""))

import orvlet_token_preview as tp  # noqa: E402


@unittest.skipUnless((MODEL / "tokenizer.json").exists(), f"tokenizer not found at {MODEL}")
class TokenPreviewTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from mlx_lm.tokenizer_utils import load

        cls.tokenizer = load(MODEL, {"trust_remote_code": False})
        cls.rows = [
            {"messages": [{"role": "user", "content": "Hi"}, {"role": "assistant", "content": "Hello there!"}]},
            {"messages": [{"role": "user", "content": "Count"}, {"role": "assistant", "content": " ".join(["word"] * 40)}]},
            {"messages": [{"role": "system", "content": "Be brief."}, {"role": "user", "content": "Q1"}, {"role": "assistant", "content": "A1"}, {"role": "user", "content": "Q2"}, {"role": "assistant", "content": "A2"}]},
        ]

    def preview(self, rows=None, **options):
        settings = {"max_seq_length": 512, "mask_prompt": False, "sequence_packing": False, "batch_size": 1}
        settings.update(options)
        return tp.build_preview(self.tokenizer, rows or self.rows, **settings)

    def test_counts_match_the_tokenizer_chat_template(self):
        result = self.preview()
        for row, sample in zip(self.rows, sorted(result["rows"], key=lambda item: item["index"])):
            expected = self.tokenizer.apply_chat_template(row["messages"], return_dict=False)
            self.assertEqual(sample["tokens"], len(expected))
        self.assertEqual(result["totalTokens"], sum(item["tokens"] for item in result["rows"]))

    def test_all_tokens_mode_trains_everything_after_the_first_token(self):
        result = self.preview()
        self.assertEqual(result["maskMode"], "all")
        for sample in result["rows"]:
            self.assertEqual(sample["trainedSpans"], [[1, sample["tokens"]]])
            self.assertEqual(sample["trainedTokens"], sample["tokens"] - 1)

    def test_assistant_only_masks_the_prompt_and_matches_the_mlx_lm_loss_mask(self):
        result = self.preview(mask_prompt=True)
        self.assertEqual(result["maskMode"], "assistant-only")
        by_index = {item["index"]: item for item in result["rows"]}
        from mlx_lm.tuner.datasets import CacheDataset, create_dataset

        dataset = CacheDataset(create_dataset(self.rows, self.tokenizer, types.SimpleNamespace(mask_prompt=True)))
        for index in range(len(self.rows)):
            tokens, offset = dataset[index]
            # mlx-lm scores target step s (token index s) when offset <= s <= length, over steps 1..length-1.
            scored = [step for step in range(1, len(tokens)) if offset <= step <= len(tokens)]
            sample = by_index[index]
            self.assertEqual(sample["trainedTokens"], len(scored))
            self.assertEqual(sample["trainedSpans"], [[scored[0], scored[-1] + 1]])
            self.assertEqual(sample["promptTokens"], offset)
        # The first sample's trained tokens decode to the assistant turn only, never the user prompt.
        trained = "".join(token["text"] for token in result["views"][0]["tokens"] if token["trained"])
        self.assertIn("Hello there!", trained)
        self.assertNotIn("Hi<", trained)
        self.assertNotIn("user", trained)

    def test_truncation_is_reported_and_clipped_to_the_context_limit(self):
        result = self.preview(mask_prompt=True, max_seq_length=32)
        by_index = {item["index"]: item for item in result["rows"]}
        long = by_index[1]
        self.assertTrue(long["truncated"])
        self.assertEqual(long["keptTokens"], 32)
        self.assertEqual(long["droppedTokens"], long["tokens"] - 32)
        self.assertEqual(long["trainedSpans"][0][1], 32)
        self.assertFalse(by_index[0]["truncated"])
        self.assertEqual(result["truncatedSamples"], sum(item["truncated"] for item in result["rows"]))
        self.assertEqual(result["droppedTokens"], sum(item["droppedTokens"] for item in result["rows"]))
        # Flagged samples are listed first.
        self.assertTrue(result["rows"][0]["truncated"])

    def test_a_limit_inside_the_prompt_leaves_nothing_to_train(self):
        result = self.preview(mask_prompt=True, max_seq_length=8)
        long = {item["index"]: item for item in result["rows"]}[1]
        self.assertTrue(long["noTrainedTokens"])
        self.assertEqual(long["trainedSpans"], [])
        self.assertGreaterEqual(result["samplesWithoutTrainedTokens"], 1)

    def test_packed_sequence_count_matches_the_trainers_packer(self):
        from orvlet_sequence_packing import pack_examples
        from mlx_lm.tuner.datasets import CacheDataset, create_dataset

        result = self.preview(sequence_packing=True, max_seq_length=64, batch_size=1)
        dataset = CacheDataset(create_dataset(self.rows, self.tokenizer, types.SimpleNamespace(mask_prompt=False)))
        expected = len(pack_examples([dataset[i] for i in range(len(self.rows))], 64, minimum_packs=1))
        self.assertEqual(result["packedSequences"], expected)
        self.assertLessEqual(result["packedSequences"], len(self.rows))
        self.assertIsNone(self.preview()["packedSequences"])

    def test_text_rows_get_an_end_token_and_cannot_be_masked(self):
        rows = [{"text": "plain words for training"}]
        result = self.preview(rows)
        self.assertEqual(result["rows"][0]["tokens"], len(self.tokenizer.encode(rows[0]["text"])) + (0 if self.tokenizer.encode(rows[0]["text"])[-1] == self.tokenizer.eos_token_id else 1))
        with self.assertRaisesRegex(ValueError, "Prompt masking"):
            self.preview(rows, mask_prompt=True)

    def test_preference_rows_are_refused_and_bad_limits_rejected(self):
        with self.assertRaisesRegex(ValueError, "Preference"):
            self.preview([{"prompt": "a", "chosen": "b", "rejected": "c"}])
        with self.assertRaisesRegex(ValueError, "at least two"):
            self.preview(max_seq_length=1)

    def test_command_line_round_trip_writes_the_result_file(self):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory) / "train.jsonl"
            data.write_text("\n".join(json.dumps(row) for row in self.rows) + "\n")
            request = {"modelPath": str(MODEL), "dataPath": directory, "maxSequenceLength": 64, "maskPrompt": True, "sequencePacking": True, "batchSize": 1, "resultPath": str(Path(directory) / "out.json")}
            (Path(directory) / "request.json").write_text(json.dumps(request))
            done = subprocess.run([sys.executable, "-E", "-s", "-B", str(HERE.parent / "orvlet_token_preview.py"), str(Path(directory) / "request.json")], capture_output=True, text=True, timeout=300)
            self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
            self.assertEqual(json.loads(done.stdout.strip().splitlines()[-1])["event"], "completed")
            out = json.loads((Path(directory) / "out.json").read_text())
            self.assertEqual(out["samples"], 3)
            self.assertEqual(out["maskMode"], "assistant-only")
            bad = subprocess.run([sys.executable, "-E", "-s", "-B", str(HERE.parent / "orvlet_token_preview.py"), str(Path(directory) / "missing.json")], capture_output=True, text=True, timeout=60)
            self.assertEqual(bad.returncode, 1)
            self.assertEqual(json.loads(bad.stdout.strip().splitlines()[-1])["event"], "error")


if __name__ == "__main__":
    unittest.main()
