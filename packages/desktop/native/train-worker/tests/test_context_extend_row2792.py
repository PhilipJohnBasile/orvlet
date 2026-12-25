# SPDX-License-Identifier: Apache-2.0
"""Row 2792: RoPE scaling config rewrite, links, seeded needle prompts, perplexity, accept/refuse rule, card."""
import json
import math
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_context_extend as ce

BASE = {"model_type": "qwen3", "architectures": ["Qwen3ForCausalLM"], "hidden_size": 32, "num_hidden_layers": 2,
        "intermediate_size": 64, "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 8, "rms_norm_eps": 1e-6,
        "vocab_size": 50, "max_position_embeddings": 64, "rope_theta": 10000.0, "rope_scaling": None, "tie_word_embeddings": True}
TEXT = " ".join("Sentence number %d describes the quiet harbour at dawn." % i for i in range(400))


def word_encode(s):
    return [sum(map(ord, w)) % 40 + 5 for w in s.split()]


def make_src(root, config=None):
    src = Path(root) / "src"
    src.mkdir()
    (src / "config.json").write_text(json.dumps(config or BASE))
    (src / "model.safetensors").write_bytes(b"weights")
    (src / "tokenizer.json").write_text("{}")
    return src


class ConfigTests(unittest.TestCase):
    def test_family_detection(self):
        self.assertTrue(ce.family_supported("qwen3"))
        self.assertFalse(ce.family_supported("no_such_family"))

    def test_linear_yarn_ntk(self):
        cfg, info = ce.rewrite_config(BASE, "linear", 2)
        self.assertEqual(cfg["rope_scaling"], {"rope_type": "linear", "factor": 2.0})
        self.assertEqual(cfg["max_position_embeddings"], 128)
        cfg, _ = ce.rewrite_config(BASE, "yarn", 4)
        self.assertEqual(cfg["rope_scaling"], {"rope_type": "yarn", "factor": 4.0, "original_max_position_embeddings": 64})
        self.assertEqual(cfg["max_position_embeddings"], 256)
        cfg, info = ce.rewrite_config(BASE, "ntk", 2)
        self.assertEqual(cfg["rope_scaling"]["rope_type"], "dynamic")
        self.assertEqual(cfg["max_position_embeddings"], 64)
        self.assertEqual(info["extendedMaxPositions"], 128)
        self.assertIsNone(BASE["rope_scaling"])  # input untouched

    def test_nested_and_rope_parameters(self):
        nested = {"model_type": "wrapper", "text_config": {**BASE, "rope_parameters": {"rope_type": "default", "rope_theta": 10000.0}}}
        cfg, _ = ce.rewrite_config(nested, "yarn", 2, supported=lambda t: True)
        self.assertEqual(cfg["text_config"]["max_position_embeddings"], 128)
        self.assertEqual(cfg["text_config"]["rope_parameters"]["rope_type"], "yarn")
        self.assertEqual(cfg["text_config"]["rope_parameters"]["rope_theta"], 10000.0)
        self.assertNotIn("rope_scaling", cfg)

    def test_refusals(self):
        for method, factor in (("bogus", 2), ("linear", 1), ("linear", 0.5), ("linear", True), ("linear", float("nan"))):
            with self.assertRaises(ce.ExtendRefused):
                ce.rewrite_config(BASE, method, factor)
        with self.assertRaises(ce.ExtendRefused):
            ce.rewrite_config({**BASE, "model_type": "no_such_family"}, "linear", 2)
        with self.assertRaises(ce.ExtendRefused):
            ce.rewrite_config({**BASE, "rope_scaling": {"rope_type": "linear", "factor": 2.0}}, "yarn", 2)
        with self.assertRaises(ce.ExtendRefused):
            ce.rewrite_config({k: v for k, v in BASE.items() if k != "max_position_embeddings"}, "linear", 2)

    def test_real_rope_classes(self):
        from mlx_lm.models.qwen3 import Model, ModelArgs
        names = {}
        for method in ce.METHODS:
            cfg, _ = ce.rewrite_config(BASE, method, 2)
            model = Model(ModelArgs.from_dict(cfg))
            names[method] = type(model.model.layers[0].self_attn.rope).__name__
        self.assertEqual(names, {"linear": "RoPE", "ntk": "DynamicNTKScalingRoPE", "yarn": "YarnRoPE"})


class CheckpointTests(unittest.TestCase):
    def test_symlink_and_hardlink(self):
        with tempfile.TemporaryDirectory() as root:
            src = make_src(root)
            dst = Path(root) / "ext"
            ce.extend_checkpoint(src, dst, "yarn", 2)
            self.assertTrue((dst / "model.safetensors").is_symlink())
            self.assertEqual((dst / "model.safetensors").read_bytes(), b"weights")
            self.assertEqual(json.loads((dst / "config.json").read_text())["max_position_embeddings"], 128)
            self.assertEqual(json.loads((src / "config.json").read_text())["max_position_embeddings"], 64)
            with self.assertRaises(ce.ExtendRefused):
                ce.extend_checkpoint(src, dst, "yarn", 2)
            hard = Path(root) / "hard"
            ce.extend_checkpoint(src, hard, "linear", 2, link="hardlink")
            self.assertEqual(os.stat(hard / "model.safetensors").st_ino, os.stat(src / "model.safetensors").st_ino)
            self.assertFalse((hard / "model.safetensors").is_symlink())
            self.assertFalse(any(p.name.endswith(".partial") for p in Path(root).iterdir()))


class NeedleTests(unittest.TestCase):
    def test_trial_shape_and_determinism(self):
        sentences = ce.split_sentences(TEXT)
        a, code_a = ce.build_trial(word_encode, sentences, 600, 0.5, 1)
        b, code_b = ce.build_trial(word_encode, sentences, 600, 0.5, 1)
        c, code_c = ce.build_trial(word_encode, sentences, 600, 0.5, 2)
        self.assertEqual((a, code_a), (b, code_b))
        self.assertNotEqual(code_a, code_c)
        self.assertLessEqual(len(a), 600)
        self.assertGreater(len(a), 540)

    def test_depth_position(self):
        sentences = ce.split_sentences(TEXT)
        vault, code = ce.make_needle(1, 0.0)
        needle = word_encode("The secret passkey for vault %s is %s." % (vault, code))

        def at(depth):
            prompt, _ = ce.build_trial(word_encode, sentences, 800, depth, 1)
            vault2, code2 = ce.make_needle(1, depth)
            n = word_encode("The secret passkey for vault %s is %s." % (vault2, code2))
            for i in range(len(prompt) - len(n) + 1):
                if prompt[i:i + len(n)] == n:
                    return i / len(prompt)
            self.fail("needle missing")
        self.assertLess(at(0.0), 0.02)
        self.assertLess(abs(at(0.5) - 0.5), 0.1)
        self.assertGreater(at(1.0), 0.9)
        self.assertLess(at(0.25), at(0.75))

    def test_short_text_refused(self):
        with self.assertRaises(ce.ExtendRefused):
            ce.build_trial(word_encode, ce.split_sentences("One short sentence."), 5000, 0.5, 1)

    def test_oracle_and_blind_generators(self):
        decode = lambda ids: " ".join(map(str, ids))  # noqa: E731
        codes = {}

        def encode(s):
            return [ord(ch) for ch in s] if len(s) < 200 else word_encode(s)

        # Character-level encode so the code is recoverable from the prompt.
        def char_encode(s):
            return [ord(ch) for ch in s]
        sentences = ce.split_sentences(TEXT)

        def oracle(prompt, max_new):
            text = "".join(chr(t) for t in prompt)
            marker = "is "
            i = text.index("The secret passkey for vault")
            j = text.index(" is ", i) + 4
            return [ord(ch) for ch in text[j:j + 6]]

        res = ce.needle_check(char_encode, lambda ids: "".join(chr(t) for t in ids), oracle, TEXT, 1500, seeds=(1, 2, 3))
        self.assertEqual(res["accuracy"], 1.0)
        self.assertEqual(len(res["trials"]), 15)
        blind = ce.needle_check(char_encode, lambda ids: "".join(chr(t) for t in ids), lambda p, n: [ord("x")] * n, TEXT, 1500)
        self.assertEqual(blind["accuracy"], 0.0)
        self.assertEqual(set(blind["perDepth"]), {"0.0", "0.25", "0.5", "0.75", "1.0"})


class DecisionTests(unittest.TestCase):
    def result(self, ppl, acc):
        return {"perplexity": {"perplexity": ppl}, "needle": {"accuracy": acc}}

    def test_thresholds_required(self):
        for bad in (None, {}, {"minNeedleAccuracy": 0.5}, {"maxPerplexity": 3}, {"minNeedleAccuracy": 0, "maxPerplexity": 3},
                    {"minNeedleAccuracy": 0.5, "maxPerplexity": -1}, {"minNeedleAccuracy": 1.5, "maxPerplexity": 3}):
            with self.assertRaises(ce.ExtendRefused):
                ce.validate_thresholds(bad)

    def test_rule(self):
        base = self.result(10.0, 1.0)
        ok, reasons, ratio = ce.decide(self.result(11.0, 0.9), base, {"minNeedleAccuracy": 0.8, "maxPerplexityRatio": 1.2})
        self.assertTrue(ok)
        self.assertAlmostEqual(ratio, 1.1)
        ok, reasons, _ = ce.decide(self.result(11.0, 0.7), base, {"minNeedleAccuracy": 0.8, "maxPerplexityRatio": 1.2})
        self.assertFalse(ok)
        self.assertEqual(len(reasons), 1)
        ok, reasons, _ = ce.decide(self.result(30.0, 0.9), base, {"minNeedleAccuracy": 0.8, "maxPerplexity": 20, "maxPerplexityRatio": 1.2})
        self.assertFalse(ok)
        self.assertEqual(len(reasons), 2)
        ok, _, _ = ce.decide(self.result(float("nan"), 1.0), base, {"minNeedleAccuracy": 0.5, "maxPerplexity": 20})
        self.assertFalse(ok)


class TinyModel(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import mlx.core as mx
        from mlx_lm.models.qwen3 import Model, ModelArgs
        mx.random.seed(0)
        cls.mx = mx
        cls.model = Model(ModelArgs.from_dict(BASE))
        mx.eval(cls.model.parameters())

    def test_window_nll_matches_full_logits_and_chunking(self):
        mx = self.mx
        ids = [(i * 7) % 50 for i in range(40)]
        logits = self.model(mx.array(ids)[None]).astype(mx.float32)[0, :-1]
        targets = mx.array(ids[1:])
        ref = float((mx.logsumexp(logits, axis=-1) - mx.take_along_axis(logits, targets[:, None], axis=-1)[:, 0]).mean())
        a = ce.window_nll(self.model, ids, chunk=7)
        b = ce.window_nll(self.model, ids, chunk=100)
        self.assertAlmostEqual(a["nll"], ref, places=4)
        self.assertAlmostEqual(a["nll"], b["nll"], places=5)
        self.assertEqual(a["tokens"], 39)
        tail = ce.window_nll(self.model, ids, chunk=7, tail_from=30)
        self.assertEqual(tail["tailTokens"], 10)

    def test_perplexity_needs_enough_text(self):
        with self.assertRaises(ce.ExtendRefused):
            ce.perplexity_check(self.model, word_encode, "a b c", 100, 64)
        out = ce.perplexity_check(self.model, word_encode, TEXT, 100, 64)
        self.assertTrue(math.isfinite(out["perplexity"]) and out["tailPerplexity"] is not None)

    def test_extend_and_verify_paths(self):
        def fake(ppl, acc):
            return {"ropeClass": "YarnRoPE", "perplexity": {"perplexity": ppl, "tailPerplexity": ppl, "length": 100},
                    "needle": {"accuracy": acc, "perDepth": {"0.0": acc}, "trials": [], "depths": [0.0], "seeds": [1]}}
        with tempfile.TemporaryDirectory() as root:
            src = make_src(root)
            base = fake(10.0, 1.0)
            with mock.patch.object(ce, "evaluate", return_value=fake(10.5, 0.9)):
                res = ce.extend_and_verify(src, Path(root) / "good", "yarn", 2, TEXT, 100, {"minNeedleAccuracy": 0.8, "maxPerplexityRatio": 1.2}, baseline=base)
            self.assertTrue(res["accepted"])
            card = json.loads((Path(root) / "good" / ce.CARD_NAME).read_text())
            self.assertEqual(card["perplexity"]["extended"]["perplexity"], 10.5)
            self.assertEqual(card["needle"]["extended"]["accuracy"], 0.9)
            self.assertEqual(card["perplexity"]["baseline"]["perplexity"], 10.0)
            ext = json.loads((Path(root) / "good" / "config.json").read_text())["orvlet_context_extension"]
            self.assertTrue(ext["accepted"])
            self.assertEqual(ext["needleAccuracy"], 0.9)
            with mock.patch.object(ce, "evaluate", return_value=fake(10.5, 0.2)):
                res = ce.extend_and_verify(src, Path(root) / "bad", "yarn", 2, TEXT, 100, {"minNeedleAccuracy": 0.8, "maxPerplexityRatio": 1.2}, baseline=base)
            self.assertFalse(res["accepted"])
            self.assertFalse((Path(root) / "bad").exists())
            refused = json.loads((Path(root) / "bad.context-extension-card.json").read_text())
            self.assertFalse(refused["accepted"])
            self.assertTrue(refused["reasons"])
            # length not beyond the original window, or beyond the extended one
            for length in (64, 129):
                with self.assertRaises(ce.ExtendRefused):
                    ce.extend_and_verify(src, Path(root) / ("len%d" % length), "yarn", 2, TEXT, length, {"minNeedleAccuracy": 0.8, "maxPerplexity": 9})
                self.assertFalse((Path(root) / ("len%d" % length)).exists())
            # evaluation failure leaves nothing behind
            with mock.patch.object(ce, "evaluate", side_effect=RuntimeError("boom")):
                with self.assertRaises(RuntimeError):
                    ce.extend_and_verify(src, Path(root) / "err", "linear", 2, TEXT, 100, {"minNeedleAccuracy": 0.8, "maxPerplexity": 9}, baseline=base)
            self.assertFalse((Path(root) / "err").exists())


if __name__ == "__main__":
    unittest.main()
