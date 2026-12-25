# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Row 1564: bounded pretraining experiments. Pure checks run anywhere; model checks need MLX."""

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orvlet_abc_row1564 as abc  # noqa: E402
import orvlet_pretrain_row1564 as pretrain  # noqa: E402

FIXTURE = Path(__file__).resolve().parents[5] / "tests" / "fixtures" / "pretraining-row1564" / "procedural-abc-cc0.abc"

try:
    import mlx.core  # noqa: F401

    HAS_MLX = True
except Exception:  # noqa: BLE001
    HAS_MLX = False

GOOD_TUNE = "X:1\nT:Test\nM:4/4\nL:1/8\nK:G\n|: GABc d2 B2 | cBAG A4 | G2 A2 B2 c2 | d4 g4 :|\n"


def tunes(count):
    return abc.split_abc_collection(FIXTURE.read_text("utf-8"))[:count]


def base_job(directory, corpus_path, **overrides):
    job = {
        "experimentDirectory": str(directory),
        "name": "test",
        "license": {"spdxId": "CC0-1.0", "attribution": "Orvlet procedural fixture"},
        "corpus": {"mode": "auto", "path": str(corpus_path)},
        "seed": 1564,
        "tokenizer": {"vocabSize": 320},
        "model": {"contextLength": 64, "dModel": 32, "layers": 1, "heads": 2, "feedForward": 64},
        "training": {"steps": 40, "batchSize": 8, "evalEvery": 20, "checkpointEvery": 20, "device": "cpu", "warmupSteps": 5},
        "domain": {"kind": "abc", "samples": 6, "maxNewTokens": 96},
    }
    job.update(overrides)
    return job


class AbcTests(unittest.TestCase):
    def test_valid_tune_is_playable_and_round_trips(self):
        tune = abc.parse_abc(GOOD_TUNE)
        self.assertTrue(tune["valid"], tune["errors"])
        self.assertTrue(tune["barsComplete"])
        self.assertEqual(tune["noteCount"], 17)
        with tempfile.TemporaryDirectory() as directory:
            midi = abc.render_midi(tune)
            wav = Path(directory) / "tune.wav"
            abc.render_wav(tune, wav)
            check = abc.check_playback(tune, midi, wav)
        self.assertTrue(check["ok"], check["problems"])

    def test_broken_notation_is_rejected_with_a_reason(self):
        for text, fragment in [
            ("X:1\nT:t\nM:4/4\nL:1/8\nK:G\nGAB q\n", "unsupported token"),
            ("T:t\nM:4/4\nL:1/8\nK:G\nGAB\n", "Missing required header X:"),
            ("X:1\nT:t\nM:4/4\nL:1/8\nK:G\n\n", "no notes"),
            ("X:1\nT:t\nM:4/4\nL:1/8\nK:H\nGAB\n", "not a supported key"),
        ]:
            tune = abc.parse_abc(text)
            self.assertFalse(tune["valid"], text)
            self.assertTrue(any(fragment in error for error in tune["errors"]), tune["errors"])

    def test_bar_accounting_distinguishes_syntax_from_complete_bars(self):
        short = abc.parse_abc("X:1\nT:t\nM:4/4\nL:1/8\nK:C\n| C D E F G A B c | C D E | C D E F G A B c | C D E F G A B c |\n")
        self.assertTrue(short["valid"])
        self.assertFalse(short["barsComplete"])
        pickup = abc.parse_abc("X:1\nT:t\nM:4/4\nL:1/8\nK:C\nG2 | c2 c2 c2 c2 | d2 d2 d2 d2 | e2 e2 e2 e2 | f6 |\n")
        self.assertTrue(pickup["barsComplete"], pickup["errors"])

    def test_key_signature_sets_pitch(self):
        tune = abc.parse_abc("X:1\nT:t\nM:4/4\nL:1/4\nK:D\nF G A B |\n")
        self.assertEqual([n["midi"] for n in tune["notes"]], [66, 67, 69, 71])

    def test_fixture_corpus_parses_completely(self):
        parsed = [abc.parse_abc(t) for t in tunes(900)]
        self.assertEqual(len(parsed), 900)
        self.assertTrue(all(p["playable"] for p in parsed))


class CommonAbcTests(unittest.TestCase):
    """The common real-world notation the subset accepts (row 1564 re-scope: real licensed corpora)."""

    def test_chords_broken_rhythm_tuplets_grace_notes_and_decorations(self):
        text = "X:1\nM:4/4\nL:1/8\nK:Ador\n|: !fermata!A>B {g}c2 (3def ~[ce]2 | (AB) c<d .e2 z2 :|\n"
        tune = abc.parse_abc(text)
        self.assertTrue(tune["valid"], tune["errors"])
        self.assertTrue(tune["barsComplete"], tune["errors"])
        lengths = [n["length"] for n in tune["notes"]]
        # A>B is 3/16 + 1/16; the triplet is three notes in the time of two eighths; the chord sounds two notes at once.
        self.assertEqual(lengths[:2], [abc.Fraction(3, 16), abc.Fraction(1, 16)])
        self.assertEqual(lengths[3:6], [abc.Fraction(1, 12)] * 3)
        chord = [n for n in tune["notes"] if n["start"] == tune["notes"][6]["start"]]
        self.assertEqual(len(chord), 2)
        with tempfile.TemporaryDirectory() as directory:
            wav = Path(directory) / "tune.wav"
            abc.render_wav(tune, wav)
            self.assertTrue(abc.check_playback(tune, abc.render_midi(tune), wav)["ok"])

    def test_endings_inline_fields_optional_title_and_section_pickups(self):
        text = "X:1\nM:6/8\nL:1/8\nK:G\nD | G2 B d2 B | c2 A F2 D |1 G3 G2 :|2 G3 G2 ||\n[K:D] A | d2 f a2 f | [M:3/4] d4 e2 | d6 |]\n"
        tune = abc.parse_abc(text)
        self.assertTrue(tune["valid"], tune["errors"])
        self.assertTrue(tune["barsComplete"])
        self.assertEqual(tune["notes"][-1]["midi"], 74, "the last note is the d above middle C")
        sharp = [n for n in tune["notes"] if n["midi"] in (66, 78)]
        self.assertTrue(sharp, "F is sharp in D major")
        self.assertTrue(abc.parse_abc("X:1\nM:none\nL:1/8\nK:none\nABcd efga\n")["valid"])

    def test_bars_are_still_checked(self):
        interior = abc.parse_abc("X:1\nM:4/4\nL:1/8\nK:C\n| C D E F G A B c | C D E | C D E F G A B c | C D E F G A B c |\n")
        self.assertTrue(interior["valid"])
        self.assertFalse(interior["barsComplete"], "a short bar inside a section is incomplete")
        long_boundary = abc.parse_abc("X:1\nM:4/4\nL:1/8\nK:C\n|: C D E F G A B c d :| C D E F G A B c |\n")
        self.assertFalse(long_boundary["barsComplete"], "no bar may be longer than the metre")
        broken = abc.parse_abc("X:1\nM:4/4\nL:1/8\nK:C\n> A B\n")
        self.assertFalse(broken["valid"])
        self.assertTrue(any("broken rhythm" in error for error in broken["errors"]))


class TokenizerAndSplitTests(unittest.TestCase):
    def test_bpe_is_lossless_deterministic_and_newline_bounded(self):
        corpus = tunes(120)
        first = pretrain.ByteBPE.train(corpus, 300, "a" * 64)
        second = pretrain.ByteBPE.train(corpus, 300, "a" * 64)
        self.assertEqual(first.to_json(), second.to_json())
        for text in corpus[:30] + ["", "\n\nX:1\n", "naïve ♪ text"]:
            self.assertEqual(first.decode(first.encode(text)), text)
        newline_tokens = [i for i in range(256, 256 + len(first.merges)) if 10 in first._pieces[i]]
        self.assertEqual(newline_tokens, [])
        self.assertLess(len(first.encode(corpus[0])), len(corpus[0].encode()))

    def test_split_is_deterministic_disjoint_and_groups_near_duplicates(self):
        documents = [{"text": t, "id": pretrain.sha256_bytes(pretrain.normalize_signature(t).encode())[:16]} for t in tunes(200)]
        variant = documents[0]["text"].replace("X:1", "X:9999").replace("T:", "T:Renamed ", 1)
        variant_doc = {"text": variant, "id": "variant"}
        first, info = pretrain.split_documents(documents + [variant_doc], 7, 0.15, 0.15)
        again, _ = pretrain.split_documents(documents + [variant_doc], 7, 0.15, 0.15)
        self.assertEqual({k: [d["id"] for d in v] for k, v in first.items()}, {k: [d["id"] for d in v] for k, v in again.items()})
        ids = [d["id"] for rows in first.values() for d in rows]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(info["duplicatesRemoved"], 1)  # the renumbered copy has the same signature
        self.assertEqual(pretrain.find_leaks(first["train"], first["validation"]), [])
        self.assertEqual(pretrain.find_leaks(first["train"], first["test"]), [])

    def test_leak_detection_finds_exact_and_near_duplicates_only(self):
        pool = tunes(60)
        make = lambda t, i: {"text": t, "id": f"d{i}"}  # noqa: E731
        train = [make(t, i) for i, t in enumerate(pool[:50])]
        exact = make(pool[3].replace("X:4", "X:77").replace("T:", "T:Copy ", 1), 100)
        lines = pool[7].split("\n")
        lines[-1] = lines[-1].replace("|]", "| z2 z2 z2 z2 |]")
        near = make("\n".join(lines), 101)
        fresh = make(pool[55], 102)
        leaks = pretrain.find_leaks(train, [exact, near, fresh])
        self.assertEqual(sorted(l["heldId"] for l in leaks), ["d100", "d101"])
        self.assertEqual({l["heldId"]: l["kind"] for l in leaks}, {"d100": "exact", "d101": "near_duplicate"})


class RejectionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.corpus = self.root / "corpus.abc"
        self.corpus.write_text("\n\n".join(tunes(600)) + "\n", "utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def run_job(self, **overrides):
        directory = self.root / f"exp-{len(list(self.root.iterdir()))}"
        report = pretrain.run_experiment(base_job(directory, self.corpus, **overrides))
        return report, directory

    def codes(self, report):
        return [r["code"] for r in report["rejections"]]

    def test_unlicensed_or_unadmitted_corpus_is_rejected_before_any_split_is_written(self):
        report, directory = self.run_job(license={})
        self.assertEqual(report["status"], "rejected")
        self.assertEqual(self.codes(report), ["license_missing"])
        self.assertFalse((directory / "splits").exists())
        report, _ = self.run_job(license={"spdxId": "Proprietary"})
        self.assertEqual(self.codes(report), ["license_not_allowed"])

    def test_io_failures_are_classified_corpus_invalid_without_absolute_paths(self):
        import os

        link = self.root / "linked.abc"
        os.symlink(self.corpus, link)
        directory_path = self.root / "a-directory"
        directory_path.mkdir()
        missing = self.root / "sub" / ".." / "missing.abc"
        unreadable = self.root / "locked.abc"
        unreadable.write_text("X:1\n", "utf-8")
        unreadable.chmod(0)
        try:
            for path, needle in [(link, "symbolic link"), (directory_path, "not a regular file"), (missing, "was not found"), (unreadable, "permission denied")]:
                if path is unreadable and os.geteuid() == 0:
                    continue
                report, _ = self.run_job(corpus={"mode": "auto", "path": str(path)})
                self.assertEqual(report["status"], "rejected", path)
                self.assertEqual(self.codes(report), ["corpus_invalid"], path)
                message = report["rejections"][0]["message"]
                self.assertIn(needle, message)
                self.assertNotIn(str(self.root), message)
                self.assertNotIn("Errno", message)
                self.assertNotIn("/", message)
        finally:
            unreadable.chmod(0o600)

    def test_missing_tokenizer_file_is_a_classified_rejection(self):
        report, _ = self.run_job(tokenizer={"vocabSize": 320, "tokenizerPath": str(self.root / "nope.json")})
        self.assertEqual(self.codes(report), ["tokenizer_drift"])
        self.assertNotIn(str(self.root), report["rejections"][0]["message"])

    def test_presplit_leakage_is_rejected_and_reported(self):
        pool = tunes(600)
        train = self.root / "train.abc"
        valid = self.root / "valid.abc"
        train.write_text("\n\n".join(pool[:500]) + "\n", "utf-8")
        leaked = pool[10].replace("X:11", "X:5000").replace("T:", "T:Same ", 1)
        valid.write_text("\n\n".join(pool[500:540] + [leaked]) + "\n", "utf-8")
        report, directory = self.run_job(corpus={"mode": "presplit", "trainPath": str(train), "validationPath": str(valid)})
        self.assertEqual(self.codes(report), ["split_leakage"])
        self.assertEqual(report["rejections"][0]["details"]["leakCount"], 1)
        self.assertFalse((directory / "model").exists())

    def test_insufficient_data_is_rejected(self):
        small = self.root / "small.abc"
        small.write_text("\n\n".join(tunes(20)) + "\n", "utf-8")
        directory = self.root / "tiny"
        report = pretrain.run_experiment(base_job(directory, small))
        self.assertEqual(self.codes(report), ["insufficient_data"])
        report, _ = self.run_job(floors={"minTrainTokens": 10_000_000})
        self.assertEqual(self.codes(report), ["insufficient_data"])
        report, _ = self.run_job(floors={"maxParametersPerTrainToken": 0.0001})
        self.assertIn("parametersPerTrainToken", report["rejections"][0]["details"]["problems"])

    def test_tokenizer_trained_on_another_split_is_drift(self):
        other = pretrain.ByteBPE.train(tunes(100), 300, "f" * 64)
        path = self.root / "foreign-tokenizer.json"
        path.write_text(json.dumps(other.to_json()), "utf-8")
        report, _ = self.run_job(tokenizer={"tokenizerPath": str(path)})
        self.assertEqual(self.codes(report), ["tokenizer_drift"])

    def test_distribution_drift_between_train_and_validation(self):
        pool = tunes(600)
        train = self.root / "train.abc"
        valid = self.root / "valid.abc"
        train.write_text("\n\n".join(pool[:500]) + "\n", "utf-8")
        prose = [{"text": "Dear reader, this prose paragraph number %d is about harbours, weather and tea. " % i * 3} for i in range(30)]
        valid.write_text("\n".join(json.dumps(row) for row in prose) + "\n", "utf-8")
        valid_jsonl = self.root / "valid.jsonl"
        valid.rename(valid_jsonl)
        report, _ = self.run_job(corpus={"mode": "presplit", "trainPath": str(train), "validationPath": str(valid_jsonl)},
                                 floors={"minValidationTokens": 100, "minValidationDocuments": 10})
        self.assertIn(self.codes(report)[0], ("tokenizer_drift",))


@unittest.skipUnless(HAS_MLX, "MLX is not installed")
class ModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.tmp.name)
        cls.corpus = cls.root / "corpus.abc"
        cls.corpus.write_text("\n\n".join(tunes(700)) + "\n", "utf-8")
        cls.first = cls.root / "first"
        cls.report = pretrain.run_experiment(base_job(cls.first, cls.corpus))

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_run_completes_reloads_and_beats_baselines(self):
        report = self.report
        self.assertEqual(report["status"], "completed", report["rejections"])
        held = report["heldOut"]
        self.assertGreater(held["improvementOverUntrained"], 0.5)
        self.assertGreater(held["improvementOverUniform"], 0.5)
        self.assertTrue(report["reload"]["ok"])
        self.assertEqual(report["reload"]["lossDelta"], 0.0)
        self.assertEqual(report["domain"]["validationDocumentsPlayableRate"], 1.0)
        self.assertIn("waveform", " ".join(report["notEstablished"]))
        self.assertEqual({c["step"] for c in report["training"]["checkpoints"]}, {20})

    def test_independent_verification_accepts_the_untouched_experiment(self):
        result = pretrain.verify_experiment(self.first)
        self.assertTrue(result["ok"], result["findings"])
        self.assertEqual(result["measurements"]["leakCount"], 0)
        self.assertAlmostEqual(result["measurements"]["reloadedValidationLoss"], self.report["heldOut"]["validationLoss"], places=4)

    def test_same_seed_on_cpu_reproduces_weights_and_losses_exactly(self):
        second = pretrain.run_experiment(base_job(self.root / "second", self.corpus))
        self.assertEqual(second["reload"]["modelSha256"], self.report["reload"]["modelSha256"])
        self.assertEqual(second["training"]["validationCurve"], self.report["training"]["validationCurve"])
        other_seed = pretrain.run_experiment(base_job(self.root / "seed2", self.corpus, seed=99))
        self.assertNotEqual(other_seed["reload"]["modelSha256"], self.report["reload"]["modelSha256"])

    def test_resume_from_checkpoint_matches_an_uninterrupted_run(self):
        interrupted = self.root / "interrupted"
        pretrain.run_experiment(base_job(interrupted, self.corpus))
        shutil.rmtree(interrupted / "model")
        (interrupted / "report.json").unlink()
        resumed = pretrain.run_experiment(base_job(interrupted, self.corpus, resume=True))
        self.assertEqual(resumed["training"]["resumedFromCheckpoint"], "step-0000020")
        self.assertEqual(resumed["training"]["startedFromStep"], 20)
        self.assertEqual(resumed["reload"]["modelSha256"], self.report["reload"]["modelSha256"])

    def test_checkpoint_for_a_different_tokenizer_is_refused(self):
        other = self.root / "other-vocab"
        shutil.copytree(self.first, other)
        report = pretrain.run_experiment(base_job(other, self.corpus, tokenizer={"vocabSize": 300}, resume=True))
        self.assertEqual(report["status"], "rejected")
        self.assertEqual(report["rejections"][0]["code"], "checkpoint_mismatch")

    def test_tampering_is_found(self):
        cases = {
            "tokenizer_drift": lambda d: (d / "tokenizer.json").write_text(
                json.dumps(pretrain.ByteBPE.train(tunes(50), 300, "0" * 64).to_json()), "utf-8"),
            "artifact_changed": lambda d: (d / "model" / "model.safetensors").write_bytes(
                (d / "model" / "model.safetensors").read_bytes()[:-1] + b"\x00"),
            "split_drift": lambda d: (d / "splits" / "validation.jsonl").write_text(
                (d / "splits" / "train.jsonl").read_text("utf-8").splitlines()[0] + "\n", "utf-8"),
        }
        for code, tamper in cases.items():
            copy = self.root / f"tamper-{code}"
            shutil.copytree(self.first, copy)
            tamper(copy)
            result = pretrain.verify_experiment(copy)
            self.assertFalse(result["ok"], code)
            self.assertIn(code, [f["code"] for f in result["findings"]])

    def test_rehashed_tampering_still_trips_the_semantic_checks(self):
        copy = self.root / "rehashed"
        shutil.copytree(self.first, copy)
        train = (copy / "splits" / "train.jsonl").read_text("utf-8").splitlines()
        validation = (copy / "splits" / "validation.jsonl")
        validation.write_text(validation.read_text("utf-8") + train[0] + "\n", "utf-8")
        report = json.loads((copy / "report.json").read_text("utf-8"))
        report["artifacts"]["splits/validation.jsonl"] = pretrain.sha256_file(validation)
        (copy / "report.json").write_text(json.dumps(report), "utf-8")
        result = pretrain.verify_experiment(copy)
        self.assertIn("split_leakage", [f["code"] for f in result["findings"]])


if __name__ == "__main__":
    unittest.main()
