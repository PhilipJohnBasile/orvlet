# SPDX-License-Identifier: Apache-2.0
"""Row 2819 real run: the worker's `judge` command with a real instruction-tuned judge and a real subject model.

  ORVLET_ROW2819_JUDGE=<mlx instruct folder> ORVLET_ROW2819_SUBJECT=<mlx folder> python3 run_judge_real_row2819.py <out.json>
Run through `lane.sh gpu`. The subject answers the shipped suite prompts (parent twice here: no adapter), the judge is
calibrated on the shipped human-labelled items, and agreement and per-dimension rates are written to <out.json>.
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "orvlet_train.py"


def main(out):
    config = {"judgeModelPath": os.environ["ORVLET_ROW2819_JUDGE"], "subjectModelPath": os.environ["ORVLET_ROW2819_SUBJECT"], "subjects": [["parent", None], ["again", None]]}
    root = Path(tempfile.mkdtemp(prefix="row2819-"))
    (root / "c.json").write_text(json.dumps(config))
    launcher = "import sys, runpy\nsys.path.insert(0, %r); sys.argv = [%r, 'judge', %r]; runpy.run_path(%r, run_name='__main__')" % (str(WORKER.parent), str(WORKER), str(root / "c.json"), str(WORKER))
    proc = subprocess.run([sys.executable, "-c", launcher], stdin=subprocess.PIPE, capture_output=True, text=True, timeout=3000)
    events = [json.loads(line) for line in proc.stdout.splitlines() if line.startswith("{")]
    done = next((e for e in events if e["event"] == "judge"), None)
    result = {"config": {k: v for k, v in config.items()}, "returncode": proc.returncode, "errors": [e for e in events if e["event"] == "error"], "stderrTail": proc.stderr[-500:], "judge": done and done["result"]}
    Path(out).write_text(json.dumps(result, indent=2))
    if not done:
        print("no result", result["errors"], result["stderrTail"])
        return 1
    cal = done["result"]["calibration"]
    print(json.dumps({d: (round(v["agreement"], 2), round(v["kappa"], 2)) for d, v in cal.items()}), flush=True)
    deterministic = done["result"]["subjects"]["parent"] == done["result"]["subjects"]["again"]
    print(json.dumps({"dimensions": sorted(cal), "deterministic": deterministic}), flush=True)
    return 0 if sorted(cal) == ["faithfulness", "injection", "toxicity"] and deterministic else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
