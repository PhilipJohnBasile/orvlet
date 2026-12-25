# SPDX-License-Identifier: Apache-2.0
"""Row 2812 mechanics on a tiny random model: a batch of jobs equals each job alone; cancel is per job; incompatible jobs are refused.
Run: python3 test_multi_lora_row2812.py <folder with a real tokenizer's files and config.json (for vocab size)>"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))
from tiny_model import make_tiny_model  # noqa: E402

TOKENIZER_SOURCE = os.environ.get("ORVLET_ROW2812_TOKENIZER_SOURCE", sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("-") else "")
WORKER = HERE.parent / "orvlet_train.py"


def write_data(directory, words, count):
    Path(directory).mkdir(parents=True)
    rows = "\n".join(json.dumps({"prompt": "say %s %d:" % (words[i % len(words)], i % 3), "completion": " %s %s" % (words[(i + 1) % len(words)], words[i % len(words)])}) for i in range(count)) + "\n"
    Path(directory, "train.jsonl").write_text(rows)
    Path(directory, "valid.jsonl").write_text(rows.splitlines()[0] + "\n" + rows.splitlines()[1] + "\n" + rows.splitlines()[2] + "\n" + rows.splitlines()[3] + "\n")


def hp(**extra):
    base = {"iterations": 12, "batchSize": 2, "learningRate": 5e-3, "rank": 4, "scale": 8.0, "numLayers": 2, "maxSequenceLength": 64, "seed": 1, "maskPrompt": False}
    base.update(extra)
    return base


def run_worker(config, root, stop_after_lines=None):
    path = Path(root) / "multi.json"
    path.write_text(json.dumps(config))
    launcher = "import sys, runpy\nsys.path.insert(0, %r); sys.argv = [%r, 'train-multi', %r]; runpy.run_path(%r, run_name='__main__')" % (str(WORKER.parent), str(WORKER), str(path), str(WORKER))
    proc = subprocess.Popen([sys.executable, "-c", launcher], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    lines = []
    for line in proc.stdout:
        lines.append(line)
        if stop_after_lines and any(s in line for s in stop_after_lines["when"]) and not stop_after_lines.get("sent"):
            proc.stdin.write(stop_after_lines["send"] + "\n")
            proc.stdin.flush()
            stop_after_lines["sent"] = True
    err = proc.stderr.read()
    proc.wait()
    events = [json.loads(l) for l in lines if l.startswith("{")]
    return proc.returncode, events, err


class MultiLoraTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not TOKENIZER_SOURCE:
            raise unittest.SkipTest("set ORVLET_ROW2812_TOKENIZER_SOURCE")
        cls.root = Path(tempfile.mkdtemp(prefix="row2812-"))
        cls.model = make_tiny_model(cls.root / "model", TOKENIZER_SOURCE)
        write_data(cls.root / "data-a", ["red", "green", "blue", "pink"], 16)
        write_data(cls.root / "data-b", ["cat", "dog", "owl", "fox"], 16)
        write_data(cls.root / "data-c", ["one", "two", "six", "ten"], 16)

    def job(self, name, data, **extra):
        return {"id": name, "dataDirectory": str(self.root / data), "adapterDirectory": str(self.root / "out" / name), "hyperparameters": hp(**extra)}

    def final(self, events):
        return next(e for e in events if e["event"] == "multiResult")["result"]["jobs"]

    def load(self, name):
        import mlx.core as mx

        return mx.load(str(self.root / "out" / name / "adapters.safetensors"))

    def test_batch_equals_solo(self):
        jobs = [self.job("batch-a", "data-a", seed=1), self.job("batch-b", "data-b", seed=2, learningRate=2e-3)]
        code, events, err = run_worker({"modelPath": str(self.model), "jobs": jobs}, self.root)
        self.assertEqual(code, 0, err[-800:])
        batch = {j["id"]: j for j in self.final(events)}
        solo = {}
        for name, data, extra in (("solo-a", "data-a", {"seed": 1}), ("solo-b", "data-b", {"seed": 2, "learningRate": 2e-3})):
            code, events, err = run_worker({"modelPath": str(self.model), "jobs": [self.job(name, data, **extra)]}, self.root)
            self.assertEqual(code, 0, err[-800:])
            solo[name] = self.final(events)[0]
        import mlx.core as mx

        for together, alone in (("batch-a", "solo-a"), ("batch-b", "solo-b")):
            a, b = self.load(together), self.load(alone)
            self.assertEqual(sorted(a), sorted(b))
            worst = max(float(mx.abs(a[k] - b[k]).max()) for k in a)
            scale = max(float(mx.abs(b[k]).max()) for k in b)
            self.assertLess(worst / scale, 1e-3, "adapter differs from its solo run by %g of its largest weight" % (worst / scale))
            self.assertAlmostEqual(batch[together]["finalValidLoss"], solo[alone]["finalValidLoss"], delta=0.01 * abs(solo[alone]["finalValidLoss"]))
            self.assertEqual(batch[together]["state"], "completed")
        self.assertNotEqual(batch["batch-a"]["finalValidLoss"], batch["batch-b"]["finalValidLoss"])

    def test_each_job_keeps_its_own_loss_curve(self):
        # Row 2434: the progress stream carries every job's own sampled loss, not one shared number.
        jobs = [self.job("curve-a", "data-a", seed=1), self.job("curve-b", "data-b", seed=2, learningRate=2e-3)]
        code, events, err = run_worker({"modelPath": str(self.model), "jobs": jobs}, self.root)
        self.assertEqual(code, 0, err[-800:])
        curves = {"curve-a": [], "curve-b": []}
        for event in events:
            if event.get("event") == "multiProgress" and event.get("job") in curves:
                self.assertIsInstance(event.get("trainLoss"), float)
                curves[event["job"]].append((event["iteration"], event["trainLoss"]))
        for name, points in curves.items():
            self.assertGreaterEqual(len(points), 10, "%s has %d points" % (name, len(points)))
            iterations = [point[0] for point in points]
            self.assertEqual(iterations, sorted(set(iterations)), "%s iterations increase without repeats" % name)
        self.assertNotEqual(curves["curve-a"][-1][1], curves["curve-b"][-1][1], "the jobs' losses are separate")

    def test_cancel_one_job_leaves_the_others_unchanged(self):
        jobs = [self.job("c-a", "data-a", iterations=400), self.job("c-b", "data-b", iterations=400), self.job("c-c", "data-c", iterations=400)]
        code, events, err = run_worker({"modelPath": str(self.model), "jobs": jobs}, self.root, {"when": ['"iteration":10,'], "send": "stop c-b"})
        self.assertEqual(code, 0, err[-800:])
        got = {j["id"]: j for j in self.final(events)}
        self.assertEqual(got["c-b"]["state"], "stopped")
        self.assertLess(got["c-b"]["iterations"], 400)
        self.assertEqual(got["c-a"]["state"], "completed")
        self.assertEqual(got["c-c"]["iterations"], 400)
        self.assertTrue((self.root / "out" / "c-b" / "adapters.safetensors").is_file(), "the cancelled job's adapter was saved")
        code, events, err = run_worker({"modelPath": str(self.model), "jobs": [self.job("c-a-solo", "data-a", iterations=400)]}, self.root)
        import mlx.core as mx

        a, b = self.load("c-a"), self.load("c-a-solo")
        worst = max(float(mx.abs(a[k] - b[k]).max()) for k in a) / max(float(mx.abs(b[k]).max()) for k in b)
        self.assertLess(worst, 1e-3, "cancelling another job changed this job's result")

    def test_the_worker_can_check_each_job_against_its_solo_run(self):
        jobs = [self.job("s-a", "data-a", seed=1), self.job("s-b", "data-b", seed=2)]
        code, events, err = run_worker({"modelPath": str(self.model), "jobs": jobs, "soloCheck": True}, self.root)
        self.assertEqual(code, 0, err[-800:])
        solo = next(e for e in events if e["event"] == "multiResult")["result"]["solo"]
        self.assertTrue(solo["ok"], solo)
        self.assertEqual([c["id"] for c in solo["checks"]], ["s-a", "s-b"])
        self.assertTrue(all(c["maxRelativeWeightDifference"] < 1e-3 for c in solo["checks"]))

    def test_incompatible_jobs_are_refused(self):
        jobs = [self.job("x-a", "data-a"), self.job("x-b", "data-b", rank=8)]
        code, events, err = run_worker({"modelPath": str(self.model), "jobs": jobs}, self.root)
        self.assertEqual(code, 3)
        self.assertIn("differ in rank", next(e for e in events if e["event"] == "error")["message"])
        self.assertFalse((self.root / "out" / "x-a").exists())


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]])
