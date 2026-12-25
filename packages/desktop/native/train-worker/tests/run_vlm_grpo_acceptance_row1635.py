# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Real-model acceptance for GRPO on a vision-language model (row 1635).

    python3 run_vlm_grpo_acceptance_row1635.py <work-directory> <mlx-vlm-model-folder> [--seed N] [--hp JSON]

Builds the generated counting fixture, starts the worker CLI as Main does (``vlm-grpo-train`` with
stdin held open, then ``vlm-grpo-evaluate`` in a fresh process) and writes ``acceptance.json``.
Nothing is downloaded.
"""

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORKER = HERE.parent / "orvlet_train.py"
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))

from vlm_grpo_fixture_row1635 import build_fixture, build_mixed_fixture  # noqa: E402
import orvlet_vlm_grpo as vlm_grpo  # noqa: E402


def run(command, path, log):
    started = time.monotonic()
    process = subprocess.Popen([sys.executable, str(WORKER), command, str(path)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, text=True, env=dict(os.environ, HF_HUB_OFFLINE="1"))
    events = []
    for line in process.stdout:
        if line.startswith("{"):
            event = json.loads(line)
            events.append(event)
            if event.get("event") in ("progress", "measured", "completed", "error", "rejected", "dataset", "admitted"):
                print(json.dumps({k: v for k, v in event.items() if k != "rows"})[:400], flush=True)
    stderr = process.stderr.read()
    process.stdin.close()
    code = process.wait()
    log.write_text(stderr[-20000:])
    return {"command": command, "exitCode": code, "seconds": round(time.monotonic() - started, 2), "events": events}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("work")
    parser.add_argument("model")
    parser.add_argument("--seed", type=int, default=1635, help="fixture seed")
    parser.add_argument("--hp", default=None, help="JSON object merged into the default hyperparameters")
    parser.add_argument("--fixture", choices=("count", "mixed"), default="count", help="mixed: one- and two-image records with every reward kind")
    args = parser.parse_args()
    work = Path(args.work)
    work.mkdir(parents=True, exist_ok=True)
    data = build_mixed_fixture(work / "data", seed=args.seed) if args.fixture == "mixed" else build_fixture(work / "data", seed=args.seed)
    extra = {"rewardScript": "reward.py"} if args.fixture == "mixed" else {}
    hp = dict(vlm_grpo.DEFAULT_HYPERPARAMETERS)
    if args.hp:
        hp.update(json.loads(args.hp))
    adapter = work / "adapter"
    job = {"modelPath": args.model, "datasetDirectory": str(data), "adapterDirectory": str(adapter), "hyperparameters": hp, **extra}
    (work / "job.json").write_text(json.dumps(job, indent=2))
    train = run("vlm-grpo-train", work / "job.json", work / "train.stderr.log")
    evaluation = None
    if train["exitCode"] == 0:
        (work / "evaluation.json").write_text(json.dumps({"modelPath": args.model, "datasetDirectory": str(data), "adapterDirectory": str(adapter),
                                                          "reportPath": str(work / "report.json"), **extra}, indent=2))
        evaluation = run("vlm-grpo-evaluate", work / "evaluation.json", work / "evaluate.stderr.log")
    report = json.loads((work / "report.json").read_text()) if (work / "report.json").exists() else None
    summary = {
        "model": args.model,
        "fixtureSeed": args.seed,
        "fixture": args.fixture,
        "hyperparameters": hp,
        "train": {k: train[k] for k in ("exitCode", "seconds")},
        "trainProgress": [{k: e.get(k) for k in ("iteration", "trainReward", "trainLoss", "skippedBatches", "gradientNorm", "peakMemoryBytes")}
                          for e in train["events"] if e.get("event") == "progress"],
        "trainCompleted": next((e for e in train["events"] if e.get("event") == "completed"), None),
        "trainError": next((e for e in train["events"] if e.get("event") == "error"), None),
        "evaluate": {k: evaluation[k] for k in ("exitCode", "seconds")} if evaluation else None,
        "report": {k: v for k, v in report.items() if k != "rows"} if report else None,
    }
    (work / "acceptance.json").write_text(json.dumps(summary, indent=2, sort_keys=True))
    print("wrote", work / "acceptance.json")


if __name__ == "__main__":
    main()
