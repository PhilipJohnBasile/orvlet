# SPDX-License-Identifier: Apache-2.0
"""Row 2735 real run: the worker's `train` entry point on a small, deliberately overfittable set with no early-stop setting.

  ORVLET_ROW2735_MODEL=<mlx folder> python3 run_best_checkpoint_real_row2735.py <out.json>
Run through `lane.sh gpu`. The run must (1) checkpoint at least every 25 iterations although saveEvery asks for 1000,
(2) report the iteration where held-out loss bottomed out, and (3) when the last evaluation is worse, finish on that
best checkpoint (stopReason bestRestored) instead of the last one.
"""
import json
import os
import random
import subprocess
import sys
import tempfile
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "orvlet_train.py"
NAMES = ["Ada", "Ben", "Cleo", "Dev", "Eli", "Fay", "Gus", "Hana"]
THINGS = ["lamp", "kettle", "ladder", "compass", "violin", "teapot", "anchor", "mirror"]


def line(rng):
    return json.dumps({"text": "%s keeps a %s in the %s and calls it number %d." % (rng.choice(NAMES), rng.choice(THINGS), rng.choice(["attic", "garage", "boat", "shed"]), rng.randint(1, 9))})


def main(out):
    model = os.environ["ORVLET_ROW2735_MODEL"]
    rng = random.Random(5)
    root = Path(tempfile.mkdtemp(prefix="row2735-"))
    data, adapter = root / "data", root / "adapter"
    data.mkdir()
    (data / "train.jsonl").write_text("\n".join(line(rng) for _ in range(16)) + "\n")
    (data / "valid.jsonl").write_text("\n".join(line(rng) for _ in range(8)) + "\n")
    iterations = 300
    job = {"modelPath": model, "dataDirectory": str(data), "adapterDirectory": str(adapter), "iterations": iterations, "saveEvery": 1000,
           "hyperparameters": {"method": "sft", "fineTuneType": "lora", "optimizer": "adam", "sequencePacking": False, "iterations": iterations,
                               "batchSize": 2, "learningRate": 1e-4, "numLayers": 8, "rank": 8, "scale": 20.0, "dropout": 0.0, "maxSequenceLength": 96,
                               "stepsPerEval": 10, "validationBatches": -1, "saveEvery": 1000, "gradientCheckpointing": False, "maskPrompt": False, "seed": 3}}
    (root / "job.json").write_text(json.dumps(job))
    solo = ("class _S:\n def rank(self): return 0\n def size(self): return 1\n"
            "mx.distributed.init = lambda *a, **k: _S(); mx.distributed.all_sum = lambda x, *a, **k: x\n")
    launcher = ("import sys, runpy, mlx.core as mx\n" + solo + "sys.path.insert(0, %r); sys.argv = [%r, 'train', %r]; runpy.run_path(%r, run_name='__main__')"
                % (str(WORKER.parent), str(WORKER), str(root / "job.json"), str(WORKER)))
    with open(root / "out", "w") as out_file, open(root / "err", "w") as err_file:
        proc = subprocess.Popen([sys.executable, "-c", launcher], stdin=subprocess.PIPE, stdout=out_file, stderr=err_file, text=True)
        proc.wait()
    events = [json.loads(l) for l in (root / "out").read_text().splitlines() if l.startswith("{")]
    done = next((e for e in events if e["event"] == "completed"), {})
    valid = [(e["iteration"], e["validLoss"]) for e in events if e["event"] == "validation"]
    saved = sorted(int(p.name.split("_")[0]) for p in adapter.glob("*_adapters.safetensors") if p.name.split("_")[0].isdigit()) if adapter.exists() else []
    notes = [e.get("message") for e in events if e["event"] == "note"]
    gaps = [b - a for a, b in zip(saved, saved[1:])]
    result = {"model": model, "returncode": proc.returncode, "completed": done, "validation": valid, "savedIterations": saved, "notes": notes,
              "cadenceNoteSeen": any("every 25" in (n or "") for n in notes),
              "checkpointGapsAtMost25": bool(gaps) and max(gaps) <= 25,
              "reportedBest": done.get("bestIteration") is not None and bool(valid) and abs(done.get("bestValidLoss", 1e9) - min(v for _, v in valid)) < 1e-9
                              and done["bestIteration"] == min(valid, key=lambda p: p[1])[0],
              "finishedOnBest": done.get("stopReason") == "bestRestored" and done.get("bestIteration") is not None and done["bestIteration"] < iterations,
              "stderrTail": (root / "err").read_text()[-300:]}
    Path(out).write_text(json.dumps(result, indent=2))
    keys = ("cadenceNoteSeen", "checkpointGapsAtMost25", "reportedBest", "finishedOnBest")
    print(json.dumps({k: result[k] for k in keys}), json.dumps({"best": done.get("bestIteration"), "iteration": done.get("iteration"), "saved": saved[:6]}), flush=True)
    return 0 if all(result[k] for k in keys) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
