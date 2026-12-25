# SPDX-License-Identifier: Apache-2.0
"""Row 2801 real run: the worker's own `train` entry point on a tiny raw-text domain corpus with replay mixing.

  ORVLET_ROW2801_MODEL=<mlx folder> python3 run_pretrain_real_row2801.py <out.json> [iterations]
Run through `lane.sh gpu`. Writes the worker's JSON-lines events and the held-out report to <out.json>.
"""
import json
import os
import random
import subprocess
import sys
import tempfile
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "orvlet_train.py"
SUBJECTS = ["the harbor master", "a tide gauge", "the night ferry", "the salt warehouse", "a pilot boat", "the north jetty"]
VERBS = ["recorded", "delayed", "inspected", "repaired", "signalled", "logged"]
OBJECTS = ["a rising tide at dawn", "the third mooring line", "forty crates of salt", "a fog bell at noon", "the eastern channel buoy", "a cracked fender"]
TAILS = ["before the shift change.", "after the storm warning.", "while the crew waited.", "under the old lantern.", "for the weekly report."]
GENERAL = [
    "Water boils at one hundred degrees Celsius at sea level.", "The capital of France is Paris and it sits on the Seine.",
    "A triangle has three sides and the angles add up to one hundred eighty degrees.", "Photosynthesis lets plants turn sunlight into chemical energy.",
    "The Moon orbits the Earth roughly once every twenty seven days.", "Bread is made from flour, water, salt and yeast.",
    "Honey bees communicate the location of flowers by dancing.", "The printing press made books far cheaper to produce in Europe.",
    "Sound travels faster in water than it does in air.", "A leap year has an extra day added to February.",
]


def domain_text(rng, count):
    return " ".join("%s %s %s %s" % (rng.choice(SUBJECTS).capitalize(), rng.choice(VERBS), rng.choice(OBJECTS), rng.choice(TAILS)) for _ in range(count))


def main(out, iterations):
    model = os.environ["ORVLET_ROW2801_MODEL"]
    rng = random.Random(11)
    root = Path(tempfile.mkdtemp(prefix="row2801-"))
    data, adapter = root / "domain", root / "adapter"
    data.mkdir()
    (data / "harbor_log_1.txt").write_text(domain_text(rng, 40))
    (data / "harbor_log_2.md").write_text(domain_text(rng, 40))
    (data / "harbor_notes.txt").write_text(domain_text(rng, 30))
    replay = root / "replay.txt"
    replay.write_text(" ".join(rng.choice(GENERAL) for _ in range(120)))
    sizes = {"domainBytes": sum(p.stat().st_size for p in data.iterdir()), "replayBytes": replay.stat().st_size}
    hp = {
        "method": "sft", "fineTuneType": "lora", "optimizer": "adam", "sequencePacking": False,
        "pretrain": {"replayShare": 0.25, "replayFile": str(replay), "heldOutShare": 0.2},
        "iterations": iterations, "batchSize": 2, "learningRate": 2e-4, "numLayers": 8, "rank": 8, "scale": 20.0,
        "dropout": 0.0, "maxSequenceLength": 128, "stepsPerEval": 20, "validationBatches": -1, "saveEvery": 1000,
        "gradientCheckpointing": False, "maskPrompt": False, "seed": 3,
    }
    job = {"modelPath": model, "dataDirectory": str(data), "adapterDirectory": str(adapter), "iterations": iterations, "saveEvery": 1000, "hyperparameters": hp}
    (root / "job.json").write_text(json.dumps(job))
    # Anaconda's MPICH aborts mx.distributed.init() on this machine; a one-process group is equivalent here.
    solo = ("class _S:\n def rank(self): return 0\n def size(self): return 1\n"
            "mx.distributed.init = lambda *a, **k: _S(); mx.distributed.all_sum = lambda x, *a, **k: x\n")
    launcher = ("import sys, runpy, mlx.core as mx\n" + solo +
                "sys.path.insert(0, %r); sys.argv = [%r, 'train', %r]; runpy.run_path(%r, run_name='__main__')"
                % (str(WORKER.parent), str(WORKER), str(root / "job.json"), str(WORKER)))
    # The worker treats end of stdin as a stop request, so keep a pipe open until it exits.
    with open(root / "stdout.txt", "w") as out_file, open(root / "stderr.txt", "w") as err_file:
        proc = subprocess.Popen([sys.executable, "-c", launcher], stdin=subprocess.PIPE, stdout=out_file, stderr=err_file, text=True)
        proc.wait()
    events = [json.loads(line) for line in (root / "stdout.txt").read_text().splitlines() if line.startswith("{")]
    proc.stderr_text = (root / "stderr.txt").read_text()
    done = next((e for e in events if e["event"] == "completed"), None)
    result = {"model": model, "returncode": proc.returncode, "corpus": sizes, "iterations": iterations, "stderrTail": proc.stderr_text[-600:], "eventNames": [e["event"] for e in events],
              "progressLossFirstLast": [next((e["trainLoss"] for e in events if e["event"] == "progress"), None), next((e["trainLoss"] for e in reversed(events) if e["event"] == "progress"), None)],
              "errors": [e for e in events if e["event"] == "error"],
              "dataset": next((e for e in events if e["event"] == "dataset"), None),
              "validation": [e for e in events if e["event"] == "validation"],
              "completed": done}
    report = (done or {}).get("pretrain") or {}
    result["domainLossFell"] = bool(report) and report["domainLossAfter"] < report["domainLossBefore"]
    result["replayChangeReported"] = bool(report) and report.get("replayLossChange") is not None
    Path(out).write_text(json.dumps(result, indent=2))
    print(json.dumps({k: result[k] for k in ("returncode", "domainLossFell", "replayChangeReported")}), json.dumps(report), flush=True)
    return 0 if result["domainLossFell"] and result["replayChangeReported"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 60))
