# SPDX-License-Identifier: Apache-2.0
"""Row 2791: vocabulary extension and tokenizer transplant on synthetic byte-level BPE models."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from safetensors.numpy import load_file, save_file
from tokenizers import Tokenizer, decoders, models, normalizers, pre_tokenizers, trainers

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_vocab_edit as ve

HIDDEN = 8
CORPUS_A = ["the quick brown fox", "hello world", "def f(x): return x", "tokens and more tokens", "cafe latte"] * 20
CORPUS_B = ["lorem ipsum dolor sit amet", "hello there world", "return value", "the end of the story"] * 20


def bpe(corpus, size, specials):
    tok = Tokenizer(models.BPE())
    tok.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False)
    tok.decoder = decoders.ByteLevel()
    tok.train_from_iterator(corpus, trainers.BpeTrainer(vocab_size=size, special_tokens=specials, initial_alphabet=pre_tokenizers.ByteLevel.alphabet()))
    return tok


def make_model(root, name, tok, tied, rows=None, seed=0):
    folder = Path(root) / name
    folder.mkdir()
    tok.save(str(folder / "tokenizer.json"))
    n = rows or tok.get_vocab_size()
    rng = np.random.default_rng(seed)
    tensors = {"model.embed_tokens.weight": rng.normal(size=(n, HIDDEN)).astype(np.float32),
               "model.layers.0.w": rng.normal(size=(HIDDEN, HIDDEN)).astype(np.float32)}
    if not tied:
        tensors["lm_head.weight"] = rng.normal(size=(n, HIDDEN)).astype(np.float32)
    save_file(tensors, str(folder / "model.safetensors"))
    (folder / "config.json").write_text(json.dumps({"model_type": "tiny", "vocab_size": n, "tie_word_embeddings": tied, "eos_token_id": 0}))
    return folder


class Extend(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.tok = bpe(CORPUS_A, 400, ["<s>"])

    def tearDown(self):
        self.tmp.cleanup()

    def check_mean(self, tied):
        model = make_model(self.root, "m", self.tok, tied)
        tokens = ["<tag:alpha>", "hello_world_ext"]
        report = ve.extend(model, self.root / "out", tokens)
        base = load_file(str(model / "model.safetensors"))
        out = load_file(str(self.root / "out" / "model.safetensors"))
        first = self.tok.get_vocab_size()
        for name in ("model.embed_tokens.weight",) + (() if tied else ("lm_head.weight",)):
            self.assertEqual(out[name].shape[0], first + 2)
            np.testing.assert_array_equal(out[name][:first], base[name])
            for entry in report["tokens"]:
                ids = self.tok.encode(entry["token"], add_special_tokens=False).ids
                np.testing.assert_allclose(out[name][entry["id"]], base[name][ids].mean(axis=0), rtol=1e-6)
        self.assertEqual(report["tied"], tied)
        self.assertEqual(json.loads((self.root / "out" / "config.json").read_text())["vocab_size"], first + 2)
        edited = Tokenizer.from_file(str(self.root / "out" / "tokenizer.json"))
        self.assertEqual(edited.encode("<tag:alpha>", add_special_tokens=False).ids, [first])
        np.testing.assert_array_equal(np.asarray(out["model.layers.0.w"]), base["model.layers.0.w"])

    def test_tied_mean_init(self):
        self.check_mean(True)

    def test_untied_mean_init(self):
        self.check_mean(False)

    def test_padding_rows_are_not_resized(self):
        rows = self.tok.get_vocab_size() + 10
        model = make_model(self.root, "m", self.tok, True, rows=rows)
        report = ve.extend(model, self.root / "out", ["<x1>", "<x2>"])
        self.assertFalse(report["resized"])
        self.assertEqual(report["newRows"], rows)
        report2 = ve.extend(model, self.root / "out2", ["<x1>", "<x2>"], exact_size=True)
        self.assertEqual(report2["newRows"], self.tok.get_vocab_size() + 2)
        self.assertEqual(load_file(str(self.root / "out2" / "model.safetensors"))["model.embed_tokens.weight"].shape[0], report2["newRows"])

    def test_refusals_leave_nothing(self):
        model = make_model(self.root, "m", self.tok, True)
        for tokens in ([], ["a", "a"], ["  "], ["hello"[:0] + "<s>"]):
            with self.assertRaises(ve.VocabEditRefused):
                ve.extend(model, self.root / "o", tokens)
        self.assertEqual([p.name for p in self.root.iterdir() if p.name.startswith("o")], [])
        ve.extend(model, self.root / "o", ["<new>"])
        with self.assertRaises(ve.VocabEditRefused):
            ve.extend(model, self.root / "o", ["<new>"])

    def test_round_trip_gate_refuses_lossy_tokenizer(self):
        lossy = bpe(CORPUS_A, 400, ["<s>"])
        lossy.normalizer = normalizers.Sequence([normalizers.NFC(), normalizers.Lowercase()])
        model = make_model(self.root, "lossy", lossy, True)
        with self.assertRaisesRegex(ve.VocabEditRefused, "Round-trip"):
            ve.extend(model, self.root / "out", ["<x>"])
        self.assertFalse((self.root / "out").exists())
        self.assertFalse((self.root / "out.partial").exists())

    def test_drafter_acceptance_rule(self):
        target = make_model(self.root, "t", self.tok, True)
        drafter = make_model(self.root, "d", self.tok, True, seed=5)
        tokens = ["<tag:a>", "<tag:b>"]
        ve.extend(target, self.root / "t2", tokens)
        ve.extend(drafter, self.root / "d2", tokens)
        ve.extend(drafter, self.root / "d3", ["<tag:other>"])
        self.assertTrue(ve.engine_accepts_drafter(target, drafter))
        self.assertTrue(ve.engine_accepts_drafter(self.root / "t2", self.root / "d2"))
        self.assertFalse(ve.engine_accepts_drafter(target, self.root / "d2"))
        self.assertFalse(ve.engine_accepts_drafter(self.root / "t2", self.root / "d3"))


class Transplant(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.a = bpe(CORPUS_A, 420, ["<s>"])
        self.b = bpe(CORPUS_B, 300, ["<s>", "<eos>"])

    def tearDown(self):
        self.tmp.cleanup()

    def test_shared_copied_composed_averaged(self):
        for tied in (True, False):
            name = "r%d" % tied
            receiver = make_model(self.root, name, self.a, tied)
            donor = make_model(self.root, "d%d" % tied, self.b, True, seed=9)
            cfg = json.loads((donor / "config.json").read_text()); cfg["eos_token_id"] = self.b.token_to_id("<eos>"); (donor / "config.json").write_text(json.dumps(cfg))
            report = ve.transplant(receiver, donor, self.root / ("out%d" % tied))
            out = load_file(str(self.root / ("out%d" % tied) / "model.safetensors"))
            base = load_file(str(receiver / "model.safetensors"))
            matrices = ["model.embed_tokens.weight"] + ([] if tied else ["lm_head.weight"])
            for matrix in matrices:
                self.assertEqual(out[matrix].shape, (self.b.get_vocab_size(), HIDDEN))
                for token, token_id in self.b.get_vocab().items():
                    shared = self.a.token_to_id(token)
                    if shared is not None:
                        np.testing.assert_array_equal(out[matrix][token_id], base[matrix][shared])
                composed = [t for t in self.b.get_vocab() if self.a.token_to_id(t) is None and t not in ("<eos>",)]
                self.assertTrue(composed)
                token = composed[0]
                try:
                    raw = bytes(ve.CHAR_TO_BYTE[c] for c in token).decode("utf-8")
                except UnicodeDecodeError:
                    raw = ""
                ids = self.a.encode(raw, add_special_tokens=False).ids if raw else []
                if ids:
                    np.testing.assert_allclose(out[matrix][self.b.token_to_id(token)], base[matrix][ids].mean(axis=0), rtol=1e-6)
            self.assertGreater(report["mapping"]["shared"], 0)
            self.assertEqual(report["specialTokenIds"]["eos_token_id"], "donor config")
            written = Tokenizer.from_file(str(self.root / ("out%d" % tied) / "tokenizer.json"))
            self.assertEqual(written.to_str(), self.b.to_str())
            self.assertTrue(ve.engine_accepts_drafter(donor, self.root / ("out%d" % tied)))
            self.assertEqual(json.loads((self.root / ("out%d" % tied) / "config.json").read_text())["vocab_size"], self.b.get_vocab_size())

    def test_lossy_donor_refused(self):
        lossy = bpe(CORPUS_B, 300, ["<s>"])
        lossy.normalizer = normalizers.Lowercase()
        receiver = make_model(self.root, "r", self.a, True)
        donor = make_model(self.root, "d", lossy, True)
        with self.assertRaisesRegex(ve.VocabEditRefused, "donor tokenizer"):
            ve.transplant(receiver, donor, self.root / "out")
        self.assertFalse((self.root / "out").exists())

    def test_wordlevel_donor_with_unk_is_refused(self):
        word = Tokenizer(models.WordLevel({"[UNK]": 0, "hello": 1, "world": 2}, unk_token="[UNK]"))
        word.pre_tokenizer = pre_tokenizers.Whitespace()
        self.assertTrue(ve.round_trip_failures(word))

    def test_battery_covers_unicode_and_code(self):
        joined = "".join(ve.BATTERY)
        self.assertIn("\u65e5", joined); self.assertIn("\U0001F680", joined); self.assertIn("def fib", joined); self.assertIn("#include", joined)
        self.assertEqual(ve.round_trip_failures(self.a), [])


if __name__ == "__main__":
    unittest.main()
