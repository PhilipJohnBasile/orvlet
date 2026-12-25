# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Exact full-state resume (row 1556): pure contract tests plus a real-MLX interrupted/resumed run.

The MLX tests build a tiny random Llama model and a character tokenizer in a temporary directory,
run the real ``orvlet_train.py train`` subprocess, interrupt it with ``pause`` on stdin, resume, and
compare against an uninterrupted run. They are skipped when this interpreter has no usable MLX or
mlx-lm (set ``ORVLET_TRAIN_TEST_PYTHON`` to an interpreter that has them).
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))

import orvlet_training_state as ts  # noqa: E402

def _interpreter():
    """ORVLET_TRAIN_TEST_PYTHON, else this interpreter when it has MLX."""
    if os.environ.get("ORVLET_TRAIN_TEST_PYTHON"):
        return os.environ["ORVLET_TRAIN_TEST_PYTHON"]
    candidates = [sys.executable]
    for candidate in candidates:
        if os.path.isfile(candidate) and subprocess.run(
            [candidate, "-c", "import mlx.core, mlx_lm"], capture_output=True, timeout=120
        ).returncode == 0:
            return candidate
    return sys.executable


PYTHON = _interpreter()
# Declared backend tolerance for the interrupted-versus-uninterrupted comparison. The same MLX build
# on the same device is deterministic, so the observed difference is expected to be exactly 0.
TOLERANCE = 1e-6
ITERATIONS = 12
PAUSE_AFTER = 6


def mlx_available():
    probe = subprocess.run(
        [PYTHON, "-c", "import mlx.core, mlx_lm, tokenizers, numpy; import mlx_lm.tuner.trainer"],
        capture_output=True,
        timeout=120,
    )
    return probe.returncode == 0


class PureContractTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)

    def tearDown(self):
        self.temporary.cleanup()

    def test_manifest_path_for_adapter_file(self):
        self.assertEqual(
            ts.manifest_path_for_adapter_file("/a/b/0000012_adapters.safetensors"), "/a/b/0000012_trainstate.json"
        )
        self.assertIsNone(ts.manifest_path_for_adapter_file("/a/b/adapters.safetensors"))

    def test_data_cursor_wraps_epochs(self):
        self.assertEqual(
            ts.data_cursor(7, 3, 5),
            {"batchesConsumed": 7, "epoch": 2, "batchInEpoch": 1, "batchesPerEpoch": 3, "dataSeed": 5},
        )

    def test_step_seed_is_pure_and_distinct(self):
        self.assertEqual(ts.step_seed(5, 9), ts.step_seed(5, 9))
        self.assertNotEqual(ts.step_seed(5, 9), ts.step_seed(5, 10))
        self.assertNotEqual(ts.step_seed(5, 9), ts.step_seed(6, 9))

    def test_objective_fingerprint_ignores_schedule_of_checkpoints_only(self):
        base = {"learningRate": 1e-4, "rank": 8, "iterations": 100, "saveEvery": 10, "stepsPerEval": 5, "gradientCheckpointing": False}
        same = dict(base, iterations=200, saveEvery=50, gradientCheckpointing=True)
        changed = dict(base, learningRate=2e-4)
        self.assertEqual(ts.objective_fingerprint(base), ts.objective_fingerprint(same))
        self.assertNotEqual(ts.objective_fingerprint(base), ts.objective_fingerprint(changed))

    def test_identity_fingerprints_follow_files(self):
        model = self.root / "model"
        data = self.root / "data"
        model.mkdir()
        data.mkdir()
        (model / "config.json").write_text('{"a":1}')
        (model / "model.safetensors").write_bytes(b"weights")
        (model / "tokenizer.json").write_text("tok")
        (data / "train.jsonl").write_text("{}\n")
        first = ts.run_identity(str(model), str(data), {"rank": 4})
        self.assertEqual(first, ts.run_identity(str(model), str(data), {"rank": 4}))
        (model / "tokenizer.json").write_text("tok2")
        self.assertEqual(ts.identity_drift(first, ts.run_identity(str(model), str(data), {"rank": 4})), ["tokenizer"])
        (data / "train.jsonl").write_text("{}\n{}\n")
        (model / "model.safetensors").write_bytes(b"weights2")
        drift = ts.identity_drift(first, ts.run_identity(str(model), str(data), {"rank": 5}))
        self.assertEqual(sorted(drift), ["baseModel", "data", "objective", "tokenizer"])

    def test_read_manifest_rejects_missing_unreadable_and_mismatched_files(self):
        with self.assertRaises(ts.ExactResumeRejected) as raised:
            ts.ExactState.read_manifest(str(self.root / "0000001_trainstate.json"))
        self.assertEqual(raised.exception.reasons, ["noTrainingState"])
        manifest_path = self.root / "0000001_trainstate.json"
        manifest_path.write_text("{not json")
        with self.assertRaises(ts.ExactResumeRejected) as raised:
            ts.ExactState.read_manifest(str(manifest_path))
        self.assertEqual(raised.exception.reasons, ["incompleteCheckpoint"])
        adapter = self.root / "0000001_adapters.safetensors"
        optimizer = self.root / "0000001_trainstate.safetensors"
        adapter.write_bytes(b"a")
        optimizer.write_bytes(b"o")

        def entry(path):
            return {"name": path.name, "bytes": path.stat().st_size, "sha256": ts.sha256_file(str(path))}

        manifest = {"format": ts.FORMAT, "iteration": 1, "files": {"adapter": entry(adapter), "optimizer": entry(optimizer)}}
        manifest_path.write_text(json.dumps(manifest))
        self.assertEqual(ts.ExactState.read_manifest(str(manifest_path), 1)["iteration"], 1)
        with self.assertRaises(ts.ExactResumeRejected):
            ts.ExactState.read_manifest(str(manifest_path), 2)
        optimizer.write_bytes(b"O")
        with self.assertRaises(ts.ExactResumeRejected) as raised:
            ts.ExactState.read_manifest(str(manifest_path), 1)
        self.assertEqual(raised.exception.reasons, ["incompleteCheckpoint"])
        optimizer.unlink()
        with self.assertRaises(ts.ExactResumeRejected):
            ts.ExactState.read_manifest(str(manifest_path), 1)

    def test_kinds_and_seed_schemes(self):
        self.assertEqual(ts.grpo_seed(5, 9), 14)
        self.assertNotEqual(ts.grpo_seed(5, 9), ts.step_seed(5, 9))
        grpo = ts.ExactState(directory=str(self.root), identity={}, job_seed=5, accumulation_steps=1, kind="grpo", rng_scheme="grpoSeedPlusIteration")
        self.assertEqual(grpo.seed_for(3), 8)
        self.assertEqual(ts.ExactState(directory=str(self.root), identity={}, job_seed=5, accumulation_steps=1).seed_for(3), ts.step_seed(5, 3))
        with self.assertRaises(ValueError):
            ts.ExactState(directory=str(self.root), identity={}, job_seed=1, accumulation_steps=1, kind="mystery")

    def test_state_exists_only_between_optimizer_updates(self):
        state = ts.ExactState(directory=str(self.root), identity={}, job_seed=1, accumulation_steps=4)
        self.assertEqual([i for i in range(1, 9) if state.at_boundary(i)], [4, 8])
        disabled = ts.ExactState(directory=str(self.root), identity={}, job_seed=1, accumulation_steps=1, enabled=False)
        self.assertFalse(disabled.at_boundary(3))

    def test_failure_mode_45_byte_flip_roundtrip_and_strict_missing_keys_by_name(self):
        # 1) Disposable fixture round-trip + deliberate 1-byte flip fails strict load with payloadDigestMismatch
        receipt = ts.verify_payload_byte_flip_roundtrip(
            str(self.root / "roundtrip"),
            adapter_bytes=b"ADAPTER_PAYLOAD_V1_0123456789",
            optimizer_bytes=b"OPTIMIZER_PAYLOAD_V1_ABCDEFGH",
            iteration=3,
            flip_index=5,
        )
        self.assertEqual(receipt["roundtripIteration"], 3)
        self.assertNotEqual(receipt["expectedOptimizerSha256"], receipt["flippedOptimizerSha256"])
        self.assertIn("payloadDigestMismatch", receipt["rejectedReasons"])

        # 2) Removing any required manifest key fails strict load naming that exact key (no silent fallback)
        manifest_path = Path(receipt["manifestPath"])
        base_manifest = json.loads(manifest_path.read_text())
        # Restore optimizer payload so digest passes before testing missing key
        (self.root / "roundtrip" / "0000003_trainstate.safetensors").write_bytes(b"OPTIMIZER_PAYLOAD_V1_ABCDEFGH")
        for missing_key in ("method", "accumulationSteps", "trainedTokens"):
            mutated = dict(base_manifest)
            del mutated[missing_key]
            bad_path = self.root / "roundtrip" / ("missing_%s.json" % missing_key)
            bad_path.write_text(json.dumps(mutated))
            with self.assertRaises(ts.ExactResumeRejected) as raised:
                ts.verify_checkpoint_roundtrip_boundary(str(bad_path), expected_iteration=3)
            self.assertIn("missingRequiredKey:" + missing_key, raised.exception.reasons)
            self.assertIn(missing_key, raised.exception.detail)

        # Nested key removal (e.g. dataCursor.dataSeed) fails loudly instead of falling back to job_seed
        nested_bad = json.loads(json.dumps(base_manifest))
        del nested_bad["dataCursor"]["dataSeed"]
        nested_path = self.root / "roundtrip" / "missing_dataseed.json"
        nested_path.write_text(json.dumps(nested_bad))
        state = ts.ExactState(
            directory=str(self.root / "roundtrip"),
            identity=base_manifest["identity"],
            job_seed=7,
            accumulation_steps=1,
        )
        with self.assertRaises(ts.ExactResumeRejected) as raised:
            state.prepare_resume(str(nested_path), 3)
        self.assertIn("missingRequiredKey:dataCursor.dataSeed", raised.exception.reasons)
        self.assertIn("dataCursor.dataSeed", raised.exception.detail)

        # 3) Missing or unexpected state/tensor keys fail loudly naming the exact key
        with self.assertRaises(ts.ExactResumeRejected) as raised:
            ts.validate_strict_state_keys({"step": [[], "uint64"]}, ("step", "state.lora_a.m"))
        self.assertIn("missingRequiredKey:state.lora_a.m", raised.exception.reasons)
        self.assertIn("state.lora_a.m", raised.exception.detail)

        with self.assertRaises(ts.ExactResumeRejected) as raised:
            ts.validate_strict_state_keys({"step": [[], "uint64"], "rogue_weight": [[4], "float32"]}, ("step",))
        self.assertIn("unexpectedKey:rogue_weight", raised.exception.reasons)
        self.assertIn("rogue_weight", raised.exception.detail)


@unittest.skipUnless(mlx_available(), "needs an interpreter with MLX, mlx-lm and tokenizers")
class RealMlxResumeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)
        cls.model = cls.root / "tiny"
        cls.data = cls.root / "data"
        subprocess.run(
            [PYTHON, str(Path(__file__).with_name("tiny_training_fixture_row1556.py")), str(cls.model), str(cls.data)],
            check=True, capture_output=True, timeout=300,
        )
        cls.full = cls.run_job("full", ITERATIONS)
        cls.part = cls.run_job("part", ITERATIONS, pause_at=PAUSE_AFTER)

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    @classmethod
    def hyperparameters(cls, **overrides):
        hp = {
            "numLayers": 2, "batchSize": 2, "learningRate": 1e-2, "maxSequenceLength": 64, "rank": 4, "scale": 8.0,
            "dropout": 0.1, "seed": 5, "gradientAccumulationSteps": 1, "validationBatches": 2, "stepsPerEval": 1000,
            "optimizer": "adamw", "method": "sft",
            "lrSchedule": {"name": "cosine_decay", "warmup": 2, "warmup_init": 0.0, "arguments": [1e-2, 20]},
        }
        hp.update(overrides)
        return hp

    @classmethod
    def run_job(cls, name, iterations, *, start=0, resume=None, pause_at=None, hp=None, model=None, data=None, adapter=None):
        directory = cls.root / name
        directory.mkdir(exist_ok=True)
        config = {
            "adapterDirectory": str(adapter or directory / "adapter"),
            "modelPath": str(model or cls.model),
            "dataDirectory": str(data or cls.data),
            "iterations": iterations,
            "startIteration": start,
            "saveEvery": 4,
            "hyperparameters": hp or cls.hyperparameters(),
        }
        if resume:
            config["resumeAdapterFile"] = str(resume)
        (directory / "job.json").write_text(json.dumps(config))
        env = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
        process = subprocess.Popen(
            [PYTHON, "-E", "-s", "-B", str(WORKER / "orvlet_train.py"), "train", str(directory / "job.json")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, cwd=str(directory), env=env,
        )
        events, sent = [], False
        for line in process.stdout:
            event = json.loads(line)
            events.append(event)
            if pause_at and not sent and event["event"] == "progress" and event["iteration"] >= pause_at:
                process.stdin.write("pause\n")
                process.stdin.flush()
                sent = True
        process.wait(timeout=600)
        process.stdout.close()
        process.stdin.close()
        return events

    @staticmethod
    def losses(events):
        return {e["iteration"]: e["trainLoss"] for e in events if e["event"] == "progress"}

    @staticmethod
    def of(events, kind):
        return [e for e in events if e["event"] == kind]

    def fresh_copy(self, name):
        """A private copy of the interrupted run's adapter directory so each case starts equal."""
        target = self.root / name / "adapter"
        if target.exists():
            shutil.rmtree(target)
        shutil.copytree(self.root / "part" / "adapter", target)
        return target

    def pause_iteration(self):
        paused = self.of(self.part, "paused")
        self.assertEqual(len(paused), 1)
        return paused[0]["iteration"]

    def test_uninterrupted_run_writes_exact_checkpoints(self):
        checkpoints = self.of(self.full, "checkpoint")
        self.assertEqual([c["iteration"] for c in checkpoints], [4, 8, 12])
        self.assertTrue(all(c.get("exactState") is True for c in checkpoints))
        self.assertEqual(self.of(self.full, "resume"), [])

    def test_interrupted_run_paused_with_exact_state(self):
        paused = self.pause_iteration()
        self.assertGreaterEqual(paused, PAUSE_AFTER)
        last = self.of(self.part, "checkpoint")[-1]
        self.assertEqual(last["iteration"], paused)
        self.assertTrue(last["exactState"])

    def test_exact_resume_matches_uninterrupted_run(self):
        import mlx.core as mx  # noqa: PLC0415 - only reachable when MLX is available

        paused = self.pause_iteration()
        adapter = self.fresh_copy("resume_exact")
        events = self.run_job(
            "resume_exact", ITERATIONS, start=paused, resume=adapter / ("%07d_adapters.safetensors" % paused), adapter=adapter
        )
        resume = self.of(events, "resume")
        self.assertEqual([(e["mode"], e["reasons"], e["iteration"]) for e in resume], [("exact", [], paused)])
        resumed, full = self.losses(events), self.losses(self.full)
        self.assertEqual(sorted(resumed), list(range(paused + 1, ITERATIONS + 1)))
        for iteration, loss in resumed.items():
            self.assertLessEqual(abs(loss - full[iteration]), TOLERANCE, "loss at %d" % iteration)
        # Learning rate (scheduler), per-step progress and trained tokens continue the same series.
        full_progress = {e["iteration"]: e for e in self.of(self.full, "progress")}
        for event in self.of(events, "progress"):
            reference = full_progress[event["iteration"]]
            self.assertAlmostEqual(event["learningRate"], reference["learningRate"], places=12)
            self.assertEqual(event["trainedTokens"], reference["trainedTokens"])
        final = "%07d" % ITERATIONS
        a = mx.load(str(self.root / "full" / "adapter" / (final + "_adapters.safetensors")))
        b = mx.load(str(adapter / (final + "_adapters.safetensors")))
        self.assertEqual(set(a), set(b))
        self.assertLessEqual(max(float(mx.abs(a[k] - b[k]).max()) for k in a), TOLERANCE)
        oa = mx.load(str(self.root / "full" / "adapter" / (final + "_trainstate.safetensors")))
        ob = mx.load(str(adapter / (final + "_trainstate.safetensors")))
        self.assertEqual(set(oa), set(ob))
        self.assertGreater(len(oa), 2)
        self.assertEqual(int(oa["step"].item()), ITERATIONS)
        self.assertEqual(int(ob["step"].item()), ITERATIONS)
        self.assertLessEqual(
            max(float(mx.abs(oa[k].astype(mx.float32) - ob[k].astype(mx.float32)).max()) for k in oa), TOLERANCE
        )
        manifest_a = json.loads((self.root / "full" / "adapter" / (final + "_trainstate.json")).read_text())
        manifest_b = json.loads((adapter / (final + "_trainstate.json")).read_text())
        self.assertEqual(manifest_a["dataCursor"], manifest_b["dataCursor"])
        self.assertEqual(manifest_a["rng"], manifest_b["rng"])
        self.assertEqual(manifest_a["identity"], manifest_b["identity"])

    def resume_with(self, name, mutate=None, **job):
        paused = self.pause_iteration()
        adapter = self.fresh_copy(name)
        if mutate:
            mutate(adapter, paused)
        preserved = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in adapter.glob("*_adapters.safetensors")}
        events = self.run_job(
            name, ITERATIONS, start=paused, resume=adapter / ("%07d_adapters.safetensors" % paused), adapter=adapter, **job
        )
        # Older adapter files are never rewritten by a resume attempt.
        for file_name, digest in preserved.items():
            self.assertEqual(hashlib.sha256((adapter / file_name).read_bytes()).hexdigest(), digest, file_name)
        return events, paused

    def assert_restart(self, events, reason_prefix, paused):
        resume = self.of(events, "resume")
        self.assertEqual(len(resume), 1, events[-1])
        self.assertEqual(resume[0]["mode"], "optimizerRestart")
        self.assertTrue(any(r.startswith(reason_prefix) for r in resume[0]["reasons"]), resume[0])
        self.assertEqual(resume[0]["iteration"], paused)
        self.assertEqual(self.of(events, "error"), [])
        self.assertEqual(len(self.of(events, "completed")), 1)
        # A fresh optimizer is not an exact continuation: no exact flag is claimed for what it writes
        # unless the new run itself saved full state (it did: its own optimizer), and the resume
        # event above is what labels it.
        return resume[0]

    def test_legacy_adapter_only_checkpoint_is_labelled_optimizer_restart(self):
        def remove_state(adapter, paused):
            (adapter / ("%07d_trainstate.json" % paused)).unlink()
            (adapter / ("%07d_trainstate.safetensors" % paused)).unlink()

        events, paused = self.resume_with("resume_legacy", remove_state)
        resume = self.assert_restart(events, "noTrainingState", paused)
        self.assertIn("adapter-only", resume["detail"])
        # The restarted optimizer's losses are a different series from the uninterrupted run's.
        full = self.losses(self.full)
        later = self.losses(events)
        self.assertTrue(any(abs(later[i] - full[i]) > 1e-4 for i in later))

    def test_incomplete_checkpoints_are_detected(self):
        def truncate(adapter, paused):
            path = adapter / ("%07d_trainstate.safetensors" % paused)
            path.write_bytes(path.read_bytes()[: max(8, path.stat().st_size // 2)])

        events, paused = self.resume_with("resume_truncated", truncate)
        self.assert_restart(events, "incompleteCheckpoint", paused)

        def corrupt_manifest(adapter, paused):
            (adapter / ("%07d_trainstate.json" % paused)).write_text('{"format": "orvlet-train-state/1"')

        events, paused = self.resume_with("resume_manifest", corrupt_manifest)
        self.assert_restart(events, "incompleteCheckpoint", paused)

        def drop_adapter_digest(adapter, paused):
            path = adapter / ("%07d_trainstate.json" % paused)
            manifest = json.loads(path.read_text())
            manifest["files"]["adapter"]["sha256"] = "0" * 64
            path.write_text(json.dumps(manifest))

        events, paused = self.resume_with("resume_digest", drop_adapter_digest)
        self.assert_restart(events, "incompleteCheckpoint", paused)

    def test_objective_drift_is_detected(self):
        events, paused = self.resume_with("resume_objective", hp=self.hyperparameters(learningRate=5e-3))
        self.assert_restart(events, "drift:objective", paused)

    def test_data_drift_is_detected(self):
        changed = self.root / "data_changed"
        changed.mkdir(exist_ok=True)
        shutil.copy(self.data / "valid.jsonl", changed / "valid.jsonl")
        lines = (self.data / "train.jsonl").read_text().splitlines()
        (changed / "train.jsonl").write_text("\n".join(lines[:-1] + [json.dumps({"text": "omega omega"})]) + "\n")
        events, paused = self.resume_with("resume_data", data=changed)
        self.assert_restart(events, "drift:data", paused)

    def test_tokenizer_and_base_model_drift_are_detected(self):
        tokenizer_model = self.root / "tiny_tokenizer"
        if tokenizer_model.exists():
            shutil.rmtree(tokenizer_model)
        shutil.copytree(self.model, tokenizer_model)
        config = json.loads((tokenizer_model / "tokenizer_config.json").read_text())
        config["model_max_length"] = 1024
        (tokenizer_model / "tokenizer_config.json").write_text(json.dumps(config))
        events, paused = self.resume_with("resume_tokenizer", model=tokenizer_model)
        self.assert_restart(events, "drift:tokenizer", paused)

        base_model = self.root / "tiny_base"
        if base_model.exists():
            shutil.rmtree(base_model)
        shutil.copytree(self.model, base_model)
        config = json.loads((base_model / "config.json").read_text())
        config["rms_norm_eps"] = 1e-6
        (base_model / "config.json").write_text(json.dumps(config))
        events, paused = self.resume_with("resume_base", model=base_model)
        self.assert_restart(events, "drift:baseModel", paused)

    # -- every local method resumes exactly (packed SFT, DPO, GRPO, accumulation > 1) ---------------------
    def build_fixture(self, name, kind):
        model, data = self.root / (name + "_model"), self.root / (name + "_data")
        subprocess.run(
            [PYTHON, str(Path(__file__).with_name("tiny_training_fixture_row1556.py")), str(model), str(data), kind],
            check=True, capture_output=True, timeout=300,
        )
        return model, data

    def assert_arrays_match(self, left, right, label):
        import mlx.core as mx  # noqa: PLC0415

        a, b = mx.load(str(left)), mx.load(str(right))
        self.assertEqual(set(a), set(b), label)
        self.assertGreater(len(a), 0)
        for key in a:
            self.assertLessEqual(float(mx.abs(a[key].astype(mx.float32) - b[key].astype(mx.float32)).max()), TOLERANCE, "%s %s" % (label, key))

    def exact_roundtrip(self, name, kind, hp, iterations, pause_at, *, rewards=False):
        """Uninterrupted run vs run paused and resumed; returns (full events, resumed events, paused iteration)."""
        model, data = self.build_fixture(name, kind)
        full = self.run_job(name + "_full", iterations, hp=hp, model=model, data=data)
        self.assertEqual(self.of(full, "error"), [], full[-1])
        self.assertTrue(all(c.get("exactState") is True for c in self.of(full, "checkpoint")), self.of(full, "checkpoint"))
        part = self.run_job(name + "_part", iterations, hp=hp, model=model, data=data, pause_at=pause_at)
        self.assertEqual(self.of(part, "error"), [], part[-1])
        paused_events = self.of(part, "paused")
        self.assertEqual(len(paused_events), 1, part[-1])
        paused = paused_events[0]["iteration"]
        self.assertGreaterEqual(paused, pause_at)
        self.assertLess(paused, iterations - 1, "the pause must land with iterations still to run")
        self.assertTrue(self.of(part, "checkpoint")[-1]["exactState"])
        adapter = self.root / (name + "_part") / "adapter"
        resumed = self.run_job(
            name + "_part", iterations, start=paused, adapter=adapter, hp=hp, model=model, data=data,
            resume=adapter / ("%07d_adapters.safetensors" % paused),
        )
        self.assertEqual(self.of(resumed, "error"), [], resumed[-1])
        resume = self.of(resumed, "resume")
        self.assertEqual([(e["mode"], e["reasons"], e["iteration"]) for e in resume], [("exact", [], paused)], resume)
        full_progress = {e["iteration"]: e for e in self.of(full, "progress")}
        resumed_progress = {e["iteration"]: e for e in self.of(resumed, "progress")}
        self.assertEqual(sorted(resumed_progress), list(range(paused + 1, iterations + 1)))
        for iteration, event in resumed_progress.items():
            reference = full_progress[iteration]
            if reference["trainLoss"] is None or event["trainLoss"] is None:
                self.assertEqual(event["trainLoss"], reference["trainLoss"], "loss at %d" % iteration)
            else:
                self.assertLessEqual(abs(event["trainLoss"] - reference["trainLoss"]), TOLERANCE, "loss at %d" % iteration)
            self.assertAlmostEqual(event["learningRate"], reference["learningRate"], places=12)
            self.assertEqual(event["trainedTokens"], reference["trainedTokens"], "trained tokens at %d" % iteration)
            if rewards:
                self.assertEqual(event["trainReward"], reference["trainReward"], "reward at %d" % iteration)
        final = "%07d" % iterations
        full_adapter = self.root / (name + "_full") / "adapter"
        self.assert_arrays_match(full_adapter / (final + "_adapters.safetensors"), adapter / (final + "_adapters.safetensors"), "adapter")
        self.assert_arrays_match(full_adapter / (final + "_trainstate.safetensors"), adapter / (final + "_trainstate.safetensors"), "optimizer")
        manifest_a = json.loads((full_adapter / (final + "_trainstate.json")).read_text())
        manifest_b = json.loads((adapter / (final + "_trainstate.json")).read_text())
        for field in ("method", "dataCursor", "rng", "identity", "extra", "scheduler", "trainedTokens"):
            self.assertEqual(manifest_a.get(field), manifest_b.get(field), field)
        return full, resumed, paused, manifest_b

    def test_packed_sft_resumes_exactly(self):
        hp = self.hyperparameters(sequencePacking=True)
        _, _, _, manifest = self.exact_roundtrip("packed", "text", hp, ITERATIONS, PAUSE_AFTER)
        self.assertEqual(manifest["method"], "packedSft")

    def test_dpo_resumes_exactly(self):
        hp = self.hyperparameters(method="dpo", dpoBeta=0.1, learningRate=1e-3, lrSchedule=None)
        _, _, _, manifest = self.exact_roundtrip("dpo", "preference", hp, ITERATIONS, PAUSE_AFTER)
        self.assertEqual(manifest["method"], "dpo")

    def test_grpo_resumes_exactly_with_loop_counters(self):
        hp = self.hyperparameters(
            method="grpo", learningRate=1e-3, lrSchedule=None, batchSize=2, grpoGroupSize=8, grpoTemperature=1.0,
            grpoEpochs=1, grpoUniformBatchLimit=64, maxSequenceLength=8, dropout=0.0,
        )
        _, _, _, manifest = self.exact_roundtrip("grpo", "unary", hp, 8, 3, rewards=True)
        self.assertEqual(manifest["method"], "grpo")
        self.assertEqual(manifest["rng"]["scheme"], "grpoSeedPlusIteration")
        self.assertGreater(manifest["extra"]["updateCount"], 0)

    def test_gradient_accumulation_above_one_resumes_exactly(self):
        hp = self.hyperparameters(gradientAccumulationSteps=2)
        full, resumed, paused, manifest = self.exact_roundtrip("accumulation", "text", hp, ITERATIONS, PAUSE_AFTER)
        self.assertEqual(paused % 2, 0, "a pause lands only between optimizer updates")
        self.assertEqual(manifest["accumulationSteps"], 2)
        self.assertEqual(manifest["scheduler"]["step"], ITERATIONS // 2)

    @unittest.skipUnless(
        os.environ.get("ORVLET_TRAIN_REAL_MODEL"),
        "set ORVLET_TRAIN_REAL_MODEL to a real MLX model folder (e.g. Qwen3-0.6B-bf16) to resume a real-size model",
    )
    def test_real_size_model_resumes_exactly(self):
        """The same exact-resume contract on a real pretrained model (SFT, packed SFT and DPO)."""
        sys.path.insert(0, str(Path(__file__).parent))
        import tiny_training_fixture_row1556 as fixture  # noqa: PLC0415

        real = Path(os.environ["ORVLET_TRAIN_REAL_MODEL"])
        # A tolerance for real-size bf16/4-bit weights; the observed difference is recorded by the receipt.
        real_tolerance = float(os.environ.get("ORVLET_TRAIN_REAL_TOLERANCE", "1e-5"))
        for mode, hp_changes, data_builder in (
            ("sft", {}, fixture.build_data),
            ("packed", {"sequencePacking": True}, fixture.build_data),
            ("dpo", {"method": "dpo", "dpoBeta": 0.1, "learningRate": 1e-4, "lrSchedule": None}, fixture.build_preference_data),
        ):
            with self.subTest(mode=mode):
                data = self.root / ("real_" + mode + "_data")
                data_builder(str(data))
                hp = self.hyperparameters(**{"learningRate": 1e-4, "maxSequenceLength": 96, "rank": 8, "dropout": 0.05,
                                             "lrSchedule": {"name": "cosine_decay", "warmup": 2, "warmup_init": 0.0, "arguments": [1e-4, 40]},
                                             **hp_changes})
                full = self.run_job("real_%s_full" % mode, 24, hp=hp, model=real, data=data)
                self.assertEqual(self.of(full, "error"), [], full[-1])
                part = self.run_job("real_%s_part" % mode, 24, hp=hp, model=real, data=data, pause_at=6)
                paused = self.of(part, "paused")
                self.assertEqual(len(paused), 1, part[-1])
                at = paused[0]["iteration"]
                self.assertLess(at, 22)
                adapter = self.root / ("real_%s_part" % mode) / "adapter"
                resumed = self.run_job("real_%s_part" % mode, 24, start=at, adapter=adapter, hp=hp, model=real, data=data,
                                       resume=adapter / ("%07d_adapters.safetensors" % at))
                self.assertEqual(self.of(resumed, "error"), [], resumed[-1])
                resume = self.of(resumed, "resume")
                self.assertEqual([(e["mode"], e["reasons"]) for e in resume], [("exact", [])], resume)
                reference = {e["iteration"]: e["trainLoss"] for e in self.of(full, "progress")}
                largest = 0.0
                for event in self.of(resumed, "progress"):
                    largest = max(largest, abs(event["trainLoss"] - reference[event["iteration"]]))
                self.assertLessEqual(largest, real_tolerance, "loss series after the pause (%s)" % mode)
                import mlx.core as mx  # noqa: PLC0415

                final = "%07d" % 24
                full_adapter = self.root / ("real_%s_full" % mode) / "adapter"
                differences = {}
                for suffix in ("adapters", "trainstate"):
                    a = mx.load(str(full_adapter / ("%s_%s.safetensors" % (final, suffix))))
                    b = mx.load(str(adapter / ("%s_%s.safetensors" % (final, suffix))))
                    self.assertEqual(set(a), set(b))
                    differences[suffix] = max(float(mx.abs(a[k].astype(mx.float32) - b[k].astype(mx.float32)).max()) for k in a)
                    self.assertLessEqual(differences[suffix], real_tolerance, "%s %s" % (mode, suffix))
                print("REAL-SIZE %s paused=%d lossDiff=%.3e adapterDiff=%.3e optimizerDiff=%.3e model=%s" % (
                    mode, at, largest, differences["adapters"], differences["trainstate"], real.name), file=sys.stderr)

    def test_resume_across_methods_is_drift_not_exact(self):
        # A packed-SFT checkpoint cannot seed a stock-SFT continuation of the same data.
        model, data = self.build_fixture("crossmethod", "text")
        hp = self.hyperparameters(sequencePacking=True)
        part = self.run_job("crossmethod_part", ITERATIONS, hp=hp, model=model, data=data, pause_at=PAUSE_AFTER)
        paused = self.of(part, "paused")[0]["iteration"]
        adapter = self.root / "crossmethod_part" / "adapter"
        resumed = self.run_job(
            "crossmethod_part", ITERATIONS, start=paused, adapter=adapter, hp=self.hyperparameters(), model=model, data=data,
            resume=adapter / ("%07d_adapters.safetensors" % paused),
        )
        resume = self.of(resumed, "resume")
        self.assertEqual(resume[0]["mode"], "optimizerRestart")
        self.assertTrue(any(reason.startswith("drift:") for reason in resume[0]["reasons"]), resume[0])
        self.assertEqual(self.of(resumed, "error"), [])


if __name__ == "__main__":
    unittest.main()
