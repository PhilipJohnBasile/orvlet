# SPDX-License-Identifier: Apache-2.0
"""Row 2795 real run: every group-relative variant trains a LoRA on arithmetic prompts scored by a local verifier script.

  ORVLET_ROW2795_MODEL=<mlx chat folder> python3 run_grpo_variants_real_row2795.py <out.json> [iterations] [variants]
Run through `lane.sh gpu`. Each variant uses the worker's own `train` entry point and the same dataset, seed and
settings; only `hyperparameters.grpoVariant` differs. Rewards come from `arithmetic_verifier.py` inside the dataset
folder, not from the built-in exact-match function.
"""
import json
import os
import random
import subprocess
import sys
import tempfile
import time
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "orvlet_train.py"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
VARIANTS = ("grpo", "dr_grpo", "dapo", "gspo", "rloo")

VERIFIER = '''"""Scores an arithmetic answer: 1 for the expected number, 0.25 for any other number, 0 without one."""
import json
import re
import sys

for line in sys.stdin:
    item = json.loads(line)
    numbers = re.findall(r"-?\\d+", item["response"])
    expected = item["expected"].strip()
    if not numbers:
        reward = 0.0
    elif numbers[-1] == expected:
        reward = 1.0
    elif expected in numbers:
        reward = 1.0
    else:
        reward = 0.25
    print(json.dumps({"reward": reward}), flush=True)
'''


def rows(rng, count):
    out = []
    for _ in range(count):
        left, right = rng.randint(1, 9), rng.randint(1, 9)
        if rng.random() < 0.3:
            left, right = max(left, right), min(left, right)
            answer = left - right
            question = "%d - %d" % (left, right)
        else:
            answer = left + right
            question = "%d + %d" % (left, right)
        out.append({"prompt": "What is %s? Answer with the number only." % question, "completion": str(answer)})
    return out


def write_data(directory, seed):
    rng = random.Random(seed)
    train, valid = rows(rng, 24), rows(rng, 16)
    directory.mkdir(parents=True, exist_ok=True)
    for name, values in (("train", train), ("valid", valid)):
        (directory / (name + ".jsonl")).write_text("".join(json.dumps(row) + "\n" for row in values))
    (directory / "arithmetic_verifier.py").write_text(VERIFIER)
    return train, valid


def baseline_reward(model_path, data, max_length):
    """The verifier reward of the untrained model on the held-out split, before any variant runs."""
    from mlx_lm.utils import load
    import orvlet_grpo as grpo

    model, tokenizer = load(model_path)
    _train, valid, _a, _b = grpo.prepare_dataset(data, tokenizer, max_length)
    rewarder = grpo.RewardFunction(data, "arithmetic_verifier.py")
    try:
        return grpo._evaluate(model, tokenizer, valid, 3, max_length, 1.0, 2795, tokenizer.eos_token_id, min(8, len(valid)), rewarder)
    finally:
        rewarder.close()


def launch(job_path):
    root = Path(job_path).parent
    solo = ("class _S:\n def rank(self): return 0\n def size(self): return 1\n"
            "mx.distributed.init = lambda *a, **k: _S(); mx.distributed.all_sum = lambda x, *a, **k: x\n")
    code = ("import sys, runpy, mlx.core as mx\n" + solo +
            "sys.path.insert(0, %r); sys.argv = [%r, 'train', %r]; runpy.run_path(%r, run_name='__main__')"
            % (str(WORKER.parent), str(WORKER), str(job_path), str(WORKER)))
    with open(root / "stdout.txt", "w") as out, open(root / "stderr.txt", "w") as err:
        process = subprocess.Popen([sys.executable, "-c", code], stdin=subprocess.PIPE, stdout=out, stderr=err, text=True)
        process.wait()
    events = [json.loads(line) for line in (root / "stdout.txt").read_text().splitlines() if line.startswith("{")]
    return process.returncode, events, (root / "stderr.txt").read_text()[-800:]


def hyperparameters(iterations, variant):
    return {
        "method": "grpo", "fineTuneType": "lora", "optimizer": "adam", "sequencePacking": False,
        "iterations": iterations, "batchSize": 2, "learningRate": 1e-4, "numLayers": -1, "rank": 8, "scale": 20.0,
        "dropout": 0.0, "maxSequenceLength": 64, "stepsPerEval": iterations, "validationBatches": 4,
        "saveEvery": iterations, "gradientCheckpointing": False, "maskPrompt": False, "seed": 2795,
        "grpoGroupSize": 3, "grpoTemperature": 1.0, "grpoClipEpsilon": 0.2, "grpoClipEpsilonHigh": 0.28,
        "grpoKlCoefficient": 0.04, "grpoEpochs": 2, "grpoUniformBatchLimit": 8,
        "grpoVariant": variant, "grpoVerifier": "arithmetic_verifier.py",
    }


def mean(values):
    return sum(values) / len(values) if values else None


def main(out, iterations, variants):
    model = os.environ["ORVLET_ROW2795_MODEL"]
    root = Path(tempfile.mkdtemp(prefix="row2795-"))
    data = root / "data"
    train, valid = write_data(data, 2795)
    result = {"model": model, "iterations": iterations, "variants": variants, "trainRows": len(train), "validRows": len(valid),
              "verifier": "arithmetic_verifier.py", "baselineHeldOutReward": baseline_reward(model, data, 64), "runs": {}}
    for variant in variants:
        workdir = root / variant
        workdir.mkdir()
        adapter = workdir / "adapter"
        job = {"modelPath": model, "dataDirectory": str(data), "adapterDirectory": str(adapter), "iterations": iterations,
               "saveEvery": iterations, "hyperparameters": hyperparameters(iterations, variant)}
        (workdir / "job.json").write_text(json.dumps(job))
        started = time.time()
        code, events, tail = launch(workdir / "job.json")
        elapsed = time.time() - started
        progress = [event for event in events if event["event"] == "progress"]
        rewards = [float(event["trainReward"]) for event in progress if event.get("trainReward") is not None]
        validation = [float(event["validReward"]) for event in events if event["event"] == "validation" and event.get("validReward") is not None]
        completed = next((event for event in events if event["event"] == "completed"), None)
        record = {
            "returncode": code, "seconds": round(elapsed, 1), "stderrTail": tail if code else "",
            "iterations": len(progress), "updates": (completed or {}).get("updates"),
            "rewardFirst": rewards[0] if rewards else None,
            "rewardLast": rewards[-1] if rewards else None,
            "rewardMeanFirstFive": mean(rewards[:5]), "rewardMeanLastFive": mean(rewards[-5:]),
            "rewardRose": bool(len(rewards) >= 4 and mean(rewards[len(rewards) // 2:]) > mean(rewards[: len(rewards) // 2])),
            "heldOutRose": bool(validation and validation[-1] > result["baselineHeldOutReward"] + 0.04),
            "heldOutRise": round(validation[-1] - result["baselineHeldOutReward"], 4) if validation else None,
            "validationRewards": validation, "skippedBatches": [e.get("skippedBatches") for e in progress][-1] if progress else None,
            "variantEcho": progress[0].get("grpoVariant") if progress else None,
            "sampleRewards": rewards[:6], "errors": [event for event in events if event["event"] == "error"],
        }
        result["runs"][variant] = record
        Path(out).write_text(json.dumps(result, indent=2))
        print(variant, {key: record[key] for key in ("returncode", "seconds", "rewardFirst", "rewardLast", "rewardRose", "validationRewards")}, flush=True)
    result["summary"] = {
        "variantsRun": len(result["runs"]),
        "variantsWithRisingTrainReward": sorted(name for name, run in result["runs"].items() if run["rewardRose"]),
        "variantsWithRisingHeldOutReward": sorted(name for name, run in result["runs"].items() if run["heldOutRose"]),
        "baselineHeldOutReward": result["baselineHeldOutReward"],
    }
    Path(out).write_text(json.dumps(result, indent=2))
    print(json.dumps(result["summary"]), flush=True)
    rose = result["summary"]["variantsWithRisingTrainReward"] or result["summary"]["variantsWithRisingHeldOutReward"]
    return 0 if result["summary"]["variantsRun"] == len(variants) and rose else 1


if __name__ == "__main__":
    Variants = sys.argv[3].split(",") if len(sys.argv) > 3 else list(VARIANTS)
    sys.exit(main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 24, Variants))
