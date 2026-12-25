# SPDX-License-Identifier: Apache-2.0
"""Row 2807 real run: the worker's own `preflight` command on a real small model and a tiny held-out set.

  ORVLET_ROW2807_MODEL=<mlx folder> python3 run_preflight_real_row2807.py <out.json>
Run through `lane.sh gpu`. Scores the same prompts with the base model, with a canon of worked examples in front, and
with the canon plus a verify-and-repair rule, and prints the three scores.
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "orvlet_train.py"
STARTS = ["the court held that", "plaintiff filed a motion", "the statute requires notice", "defendant appealed the verdict", "the judge ruled the evidence", "counsel argued the clause"]
ENDS = ["the contract was void.", "to dismiss the claim.", "to the tenant in writing.", "to the higher court.", "inadmissible at trial.", "bars all damages."]


def row(i):
    return {"prompt": "%s %s:" % (STARTS[i % 6], ["alpha", "beta", "gamma", "delta"][i % 4]), "completion": " %s" % ENDS[i % 6]}


def main(out):
    model = os.environ["ORVLET_ROW2807_MODEL"]
    root = Path(tempfile.mkdtemp(prefix="row2807-"))
    config = {"modelPath": model, "rows": [row(i) for i in range(12)], "canon": "Finish each legal sentence the way the examples do.", "fewShot": [row(i) for i in range(6)], "verifierPattern": r"\.$", "maxTokens": 12}
    (root / "preflight.json").write_text(json.dumps(config))
    launcher = ("import sys, runpy\nsys.path.insert(0, %r); sys.argv = [%r, 'preflight', %r]; runpy.run_path(%r, run_name='__main__')" % (str(WORKER.parent), str(WORKER), str(root / "preflight.json"), str(WORKER)))
    proc = subprocess.run([sys.executable, "-c", launcher], stdin=subprocess.PIPE, capture_output=True, text=True, timeout=1200)
    events = [json.loads(line) for line in proc.stdout.splitlines() if line.startswith("{")]
    done = next((e for e in events if e["event"] == "preflight"), None)
    result = {"model": model, "returncode": proc.returncode, "stderrTail": proc.stderr[-500:], "errors": [e for e in events if e["event"] == "error"], "preflight": done}
    Path(out).write_text(json.dumps(result, indent=2))
    arms = {a["id"]: a for a in (done or {"result": {"arms": []}})["result"]["arms"]} if done else {}
    print(json.dumps({k: (round(v["score"], 3), v["seconds"]) for k, v in arms.items()}), flush=True)
    return 0 if done and {"base", "canon", "verify-repair"} <= set(arms) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
