# SPDX-License-Identifier: Apache-2.0
"""Row 2811 real run: the worker's own `train` entry point with early stopping on a deliberately overfittable set.

  ORVLET_ROW2811_MODEL=<mlx folder> python3 run_early_stop_real_row2811.py <out.json>
Run through `lane.sh gpu`. Two runs on the same data: patience 0 (full budget) and patience 3; the second must stop
before its budget, keep the best held-out evaluation's adapter, and not finish with a worse held-out loss.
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
    return json.dumps({"text": "%s keeps a %s in the %s and calls it number %d." % (rng.choice(NAMES), rng.choice(THINGS), rng.choice(["attic", "garage", "boat", "shed"]), rng.randrange(100))})


def run(model, root, name, hp_extra, iterations):
    data, adapter = root / "data", root / ("adapter-" + name)
    job = {"modelPath": model, "dataDirectory": str(data), "adapterDirectory": str(adapter), "iterations": iterations, "saveEvery": 1000,
           "hyperparameters": {"method": "sft", "fineTuneType": "lora", "optimizer": "adam", "sequencePacking": False, "iterations": iterations,
                               "batchSize": 2, "learningRate": 1e-4, "numLayers": 8, "rank": 8, "scale": 20.0, "dropout": 0.0, "maxSequenceLength": 96,
                               "stepsPerEval": 10, "validationBatches": -1, "saveEvery": 1000, "gradientCheckpointing": False, "maskPrompt": False, "seed": 3, **hp_extra}}
    (root / (name + ".json")).write_text(json.dumps(job))
    solo = ("class _S:\n def rank(self): return 0\n def size(self): return 1\n"
            "mx.distributed.init = lambda *a, **k: _S(); mx.distributed.all_sum = lambda x, *a, **k: x\n")
    launcher = ("import sys, runpy, mlx.core as mx\n" + solo + "sys.path.insert(0, %r); sys.argv = [%r, 'train', %r]; runpy.run_path(%r, run_name='__main__')"
                % (str(WORKER.parent), str(WORKER), str(root / (name + ".json")), str(WORKER)))
    with open(root / (name + ".out"), "w") as out_file, open(root / (name + ".err"), "w") as err_file:
        proc = subprocess.Popen([sys.executable, "-c", launcher], stdin=subprocess.PIPE, stdout=out_file, stderr=err_file, text=True)
        proc.wait()
    events = [json.loads(l) for l in (root / (name + ".out")).read_text().splitlines() if l.startswith("{")]
    done = next((e for e in events if e["event"] == "completed"), None)
    return {"returncode": proc.returncode, "validation": [(e["iteration"], e["validLoss"]) for e in events if e["event"] == "validation"], "completed": done,
            "errors": [e for e in events if e["event"] == "error"], "stderrTail": (root / (name + ".err")).read_text()[-400:],
            "adapterFiles": sorted(p.name for p in adapter.glob("*.safetensors")) if adapter.exists() else []}


def main(out):
    model = os.environ["ORVLET_ROW2811_MODEL"]
    rng = random.Random(5)
    root = Path(tempfile.mkdtemp(prefix="row2811-"))
    (root / "data").mkdir()
    (root / "data" / "train.jsonl").write_text("\n".join(line(rng) for _ in range(16)) + "\n")
    (root / "data" / "valid.jsonl").write_text("\n".join(line(rng) for _ in range(8)) + "\n")
    iterations = 300
    full = run(model, root, "full", {}, iterations)
    early = run(model, root, "early", {"earlyStopPatience": 3, "earlyStopMinDelta": 0.0}, iterations)
    ed = early["completed"] or {}
    fv = [v for _, v in full["validation"]]
    ev = [v for _, v in early["validation"]]
    result = {"model": model, "iterations": iterations, "full": full, "early": early,
              "stoppedBeforeBudget": ed.get("stopReason") == "earlyStop" and ed.get("iteration", iterations) < iterations,
              "bestIterationReported": ed.get("bestIteration"), "bestValidLossReported": ed.get("bestValidLoss"),
              "bestIsMinimumOfEvaluated": bool(ev) and ed.get("bestValidLoss") is not None and abs(ed["bestValidLoss"] - min(ev)) < 1e-9,
              "earlyBestNotWorseThanFullFinal": bool(fv) and ed.get("bestValidLoss") is not None and ed["bestValidLoss"] <= fv[-1] + 1e-9}
    Path(out).write_text(json.dumps(result, indent=2))
    keys = ("stoppedBeforeBudget", "bestIsMinimumOfEvaluated", "earlyBestNotWorseThanFullFinal")
    print(json.dumps({k: result[k] for k in keys}), json.dumps({"best": ed.get("bestIteration"), "stoppedAt": ed.get("iteration")}), flush=True)
    return 0 if all(result[k] for k in keys) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
