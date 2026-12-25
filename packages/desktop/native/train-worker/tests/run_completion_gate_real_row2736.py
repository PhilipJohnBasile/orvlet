# SPDX-License-Identifier: Apache-2.0
"""Row 2736 real run: the worker's own `train` entry point with prompt masking, on a dataset with one row whose boundary
leaves too few completion tokens (refused before any step) and on a clean dataset (trains).

  ORVLET_ROW2736_MODEL=<mlx folder> python3 run_completion_gate_real_row2736.py <out.json>
Run through `lane.sh gpu`.
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "orvlet_train.py"
LONG = "Describe the afternoon in the harbour town where the boats come in and the gulls follow them home over the grey water"


def rows(short_at=None):
    out = []
    for i in range(12):
        completion = "ok" if i == short_at else "%s, number %d, as the light fades over the quay." % (LONG, i)
        out.append(json.dumps({"prompt": "Write about harbour scene %d." % i, "completion": completion}))
    return "\n".join(out) + "\n"


def run(model, root, name, short_at):
    data, adapter = root / (name + "-data"), root / (name + "-adapter")
    data.mkdir()
    (data / "train.jsonl").write_text(rows(short_at))
    (data / "valid.jsonl").write_text(rows(None))
    job = {"modelPath": model, "dataDirectory": str(data), "adapterDirectory": str(adapter), "iterations": 2, "saveEvery": 1000,
           "hyperparameters": {"method": "sft", "fineTuneType": "lora", "optimizer": "adam", "sequencePacking": False, "iterations": 2,
                               "batchSize": 2, "learningRate": 1e-5, "numLayers": 2, "rank": 4, "scale": 20.0, "dropout": 0.0, "maxSequenceLength": 128,
                               "stepsPerEval": 10, "validationBatches": 1, "saveEvery": 1000, "gradientCheckpointing": False, "maskPrompt": True, "seed": 3}}
    (root / (name + ".json")).write_text(json.dumps(job))
    solo = ("class _S:\n def rank(self): return 0\n def size(self): return 1\n"
            "mx.distributed.init = lambda *a, **k: _S(); mx.distributed.all_sum = lambda x, *a, **k: x\n")
    launcher = ("import sys, runpy, mlx.core as mx\n" + solo + "sys.path.insert(0, %r); sys.argv = [%r, 'train', %r]; runpy.run_path(%r, run_name='__main__')"
                % (str(WORKER.parent), str(WORKER), str(root / (name + ".json")), str(WORKER)))
    with open(root / (name + ".out"), "w") as out_file, open(root / (name + ".err"), "w") as err_file:
        proc = subprocess.Popen([sys.executable, "-c", launcher], stdin=subprocess.PIPE, stdout=out_file, stderr=err_file, text=True)
        proc.wait()
    events = [json.loads(line) for line in (root / (name + ".out")).read_text().splitlines() if line.startswith("{")]
    return {"returncode": proc.returncode, "events": [e["event"] for e in events], "errors": [e for e in events if e["event"] == "error"],
            "completed": next((e for e in events if e["event"] == "completed"), None), "stderrTail": (root / (name + ".err")).read_text()[-300:]}


def main(out):
    model = os.environ["ORVLET_ROW2736_MODEL"]
    root = Path(tempfile.mkdtemp(prefix="row2736-"))
    bad = run(model, root, "bad", 4)
    good = run(model, root, "good", None)
    message = (bad["errors"][0]["message"] if bad["errors"] else "")
    result = {"model": model, "bad": bad, "good": good,
              "badRefused": "fewer than 10 completion tokens" in message and "row 5" in message and "dataset" not in bad["events"] and bad["completed"] is None,
              "goodTrained": good["completed"] is not None and not good["errors"]}
    Path(out).write_text(json.dumps(result, indent=2))
    print(json.dumps({"badRefused": result["badRefused"], "goodTrained": result["goodTrained"], "message": message[:200]}), flush=True)
    return 0 if result["badRefused"] and result["goodTrained"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
