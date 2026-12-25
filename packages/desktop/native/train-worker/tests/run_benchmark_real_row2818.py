# SPDX-License-Identifier: Apache-2.0
"""Row 2818 real run: the worker's `benchmark` command on real benchmark rows (HellaSwag, MMLU, GSM8K) for a real small model.

  ORVLET_ROW2818_MODEL=<mlx folder> ORVLET_ROW2818_ROWS=<folder with hellaswag.jsonl mmlu.jsonl gsm8k.jsonl> python3 run_benchmark_real_row2818.py <out.json> [limit]
Run through `lane.sh gpu`. Rows are the first rows of each benchmark's published split, fetched from its Hub dataset page.
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "orvlet_train.py"


def main(out, limit):
    model, rows = os.environ["ORVLET_ROW2818_MODEL"], Path(os.environ["ORVLET_ROW2818_ROWS"])
    results = {}
    for name in ("hellaswag", "mmlu", "gsm8k"):
        root = Path(tempfile.mkdtemp(prefix="row2818-"))
        config = {"modelPath": model, "benchmark": name, "rowsPath": str(rows / (name + ".jsonl")), "limit": limit, "targets": [{"label": "model"}, {"label": "model again"}]}
        (root / "c.json").write_text(json.dumps(config))
        launcher = "import sys, runpy\nsys.path.insert(0, %r); sys.argv = [%r, 'benchmark', %r]; runpy.run_path(%r, run_name='__main__')" % (str(WORKER.parent), str(WORKER), str(root / "c.json"), str(WORKER))
        proc = subprocess.run([sys.executable, "-c", launcher], stdin=subprocess.PIPE, capture_output=True, text=True, timeout=3000)
        events = [json.loads(line) for line in proc.stdout.splitlines() if line.startswith("{")]
        done = next((e for e in events if e["event"] == "benchmark"), None)
        results[name] = {"returncode": proc.returncode, "result": done and done["result"], "errors": [e for e in events if e["event"] == "error"], "stderrTail": proc.stderr[-400:]}
        print(name, json.dumps(done and [(r["label"], r["correct"], r["total"]) for r in done["result"]["results"]]), flush=True)
    Path(out).write_text(json.dumps(results, indent=2))
    ok = all(r["result"] and r["result"]["rows"] == limit for r in results.values())
    # The same model scored twice on the same rows must give the same answer (greedy, offline).
    same = all(r["result"] and r["result"]["results"][0]["correct"] == r["result"]["results"][1]["correct"] for r in results.values())
    print(json.dumps({"allBenchmarksRan": ok, "deterministic": same}), flush=True)
    return 0 if ok and same else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 30))
