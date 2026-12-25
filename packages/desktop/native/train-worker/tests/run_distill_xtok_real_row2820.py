# SPDX-License-Identifier: Apache-2.0
"""Row 2820 real run: cross-tokenizer distillation between two real models with different tokenizers.

  ORVLET_ROW2820_TEACHER=<mlx folder> ORVLET_ROW2820_STUDENT=<mlx folder with another tokenizer> python3 run_distill_xtok_real_row2820.py <out.json> [iterations]
Run through `lane.sh gpu`. Same prompts and held-out references for the untrained student, the universal-logit aligned run and
the sequence-distillation run; prints held-out reference NLL and exact match for each.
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


def rows(words, count):
    return "\n".join(json.dumps({"prompt": "%s %s:" % (STARTS[i % 6], words[i % len(words)]), "completion": " %s" % ENDS[i % 6]}) for i in range(count)) + "\n"


def main(out, iterations):
    root = Path(tempfile.mkdtemp(prefix="row2820-"))
    (root / "train.jsonl").write_text(rows(["alpha", "beta", "gamma", "delta"], 24))
    (root / "held.jsonl").write_text(rows(["epsilon", "zeta"], 12))
    config = {"teacherPath": os.environ["ORVLET_ROW2820_TEACHER"], "studentPath": os.environ["ORVLET_ROW2820_STUDENT"], "trainPath": str(root / "train.jsonl"), "heldOutPath": str(root / "held.jsonl"), "outDirectory": str(root / "out"),
              "hyperparameters": {"iterations": iterations, "learningRate": 1e-4, "rank": 8, "scale": 20.0, "numLayers": 8, "maxSequenceLength": 64, "seed": 3, "maxNewTokens": 12, "hardLabelWeight": 0.1}}
    (root / "c.json").write_text(json.dumps(config))
    launcher = "import sys, runpy\nsys.path.insert(0, %r); sys.argv = [%r, 'distill-xtok', %r]; runpy.run_path(%r, run_name='__main__')" % (str(WORKER.parent), str(WORKER), str(root / "c.json"), str(WORKER))
    proc = subprocess.run([sys.executable, "-c", launcher], stdin=subprocess.PIPE, capture_output=True, text=True, timeout=3000)
    events = [json.loads(line) for line in proc.stdout.splitlines() if line.startswith("{")]
    done = next((e for e in events if e["event"] == "distillXtok"), None)
    result = {"config": config, "returncode": proc.returncode, "errors": [e for e in events if e["event"] == "error"], "stderrTail": proc.stderr[-600:], "progress": [e for e in events if e["event"] == "distillXtokProgress"][-6:], "result": done and done["result"], "adapterFiles": sorted(str(p.relative_to(root)) for p in (root / "out").rglob("*.safetensors"))}
    Path(out).write_text(json.dumps(result, indent=2))
    if not done:
        print("no result", result["errors"], result["stderrTail"])
        return 1
    r = done["result"]
    print(json.dumps({"teacher": (round(r["teacher"]["referenceNll"], 3), r["teacher"]["exactMatch"]), **{k: (round(v["referenceNll"], 3), v["exactMatch"]) for k, v in r["arms"].items()}, "tokenizers": [r["teacherTokenizer"], r["studentTokenizer"]]}), flush=True)
    arms = r["arms"]
    ok = r["teacherTokenizer"] != r["studentTokenizer"] and arms["aligned"]["referenceNll"] < arms["base"]["referenceNll"] and arms["sequence"]["referenceNll"] < arms["base"]["referenceNll"]
    print(json.dumps({"alignedBeatsBase": arms["aligned"]["referenceNll"] < arms["base"]["referenceNll"], "sequenceBeatsBase": arms["sequence"]["referenceNll"] < arms["base"]["referenceNll"], "alignedVsSequenceNll": [arms["aligned"]["referenceNll"], arms["sequence"]["referenceNll"]]}), flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 150))
