# SPDX-License-Identifier: Apache-2.0
"""Row 2802 real comparison: post-training quantization (arm A) versus quantization-aware training (arm B).

  ORVLET_ROW2802_MODEL=<mlx folder> python3 run_qat_real_row2802.py <out.json> [iterations] [seeds,comma] [bits] [group] [learningRate]
Run through `lane.sh gpu`. Both arms use the worker's own `train` entry point with the same data, seed and settings;
only `hyperparameters.qat` differs. Each adapter is fused into the full-precision base (the worker's fuse step), scored on a
held-out file, then quantized with mlx-lm's quantize_model and scored again.
"""
import json
import math
import os
import random
import subprocess
import sys
import tempfile
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "orvlet_train.py"
SUBJECTS = ["the harbor master", "a tide gauge", "the night ferry", "the salt warehouse", "a pilot boat", "the north jetty", "the customs clerk", "an old lighthouse"]
VERBS = ["recorded", "delayed", "inspected", "repaired", "signalled", "logged", "measured", "reported"]
OBJECTS = ["a rising tide at dawn", "the third mooring line", "forty crates of salt", "a fog bell at noon", "the eastern channel buoy", "a cracked fender", "two broken lanterns", "the morning cargo manifest"]
TAILS = ["before the shift change.", "after the storm warning.", "while the crew waited.", "under the old lantern.", "for the weekly report.", "despite the heavy rain."]


def sentence(rng):
    return "%s %s %s %s" % (rng.choice(SUBJECTS).capitalize(), rng.choice(VERBS), rng.choice(OBJECTS), rng.choice(TAILS))


def write_rows(path, rng, n):
    with open(path, "w") as handle:
        for _ in range(n):
            handle.write(json.dumps({"text": " ".join(sentence(rng) for _ in range(3))}) + "\n")


def launch(job_path):
    # Anaconda's MPICH aborts mx.distributed.init() on this machine; a one-process group is equivalent here.
    solo = ("class _S:\n def rank(self): return 0\n def size(self): return 1\n"
            "mx.distributed.init = lambda *a, **k: _S(); mx.distributed.all_sum = lambda x, *a, **k: x\n")
    code = ("import sys, runpy, mlx.core as mx\n" + solo +
            "sys.path.insert(0, %r); sys.argv = [%r, 'train', %r]; runpy.run_path(%r, run_name='__main__')"
            % (str(WORKER.parent), str(WORKER), str(job_path), str(WORKER)))
    root = Path(job_path).parent
    with open(root / "stdout.txt", "w") as out, open(root / "stderr.txt", "w") as err:
        proc = subprocess.Popen([sys.executable, "-c", code], stdin=subprocess.PIPE, stdout=out, stderr=err, text=True)
        proc.wait()
    events = [json.loads(line) for line in (root / "stdout.txt").read_text().splitlines() if line.startswith("{")]
    return proc.returncode, events, (root / "stderr.txt").read_text()[-600:]


def held_out_loss(model, tokenizer, rows, mx):
    total, count = 0.0, 0
    for text in rows:
        ids = tokenizer.encode(text) + [tokenizer.eos_token_id]
        x = mx.array([ids])
        logits = model(x[:, :-1]).astype(mx.float32)
        nll = mx.logsumexp(logits, axis=-1) - mx.take_along_axis(logits, x[:, 1:, None], axis=-1).squeeze(-1)
        total += float(nll.sum().item())
        count += len(ids) - 1
    return total / count


def evaluate(model_path, adapter, held, bits, group):
    import mlx.core as mx
    from mlx_lm.utils import load, quantize_model

    model, tokenizer, config = load(model_path, adapter_path=adapter, return_config=True) if adapter else (*load(model_path), {})
    if not adapter:
        config = json.loads((Path(model_path) / "config.json").read_text())
    from mlx.utils import tree_unflatten
    fused = [(n, m.fuse()) for n, m in model.named_modules() if hasattr(m, "fuse")]
    if fused:
        model.update_modules(tree_unflatten(fused))
    fp = held_out_loss(model, tokenizer, held, mx)
    model, _ = quantize_model(model, config, group, bits)
    mx.eval(model.parameters())
    return fp, held_out_loss(model, tokenizer, held, mx)


def arm_job(model, data, adapter, hp):
    return {"modelPath": model, "dataDirectory": str(data), "adapterDirectory": str(adapter), "iterations": hp["iterations"], "saveEvery": 1000, "hyperparameters": hp}


def main(out, iterations, seeds, bits, group, learning_rate=3e-4):
    model = os.environ["ORVLET_ROW2802_MODEL"]
    root = Path(tempfile.mkdtemp(prefix="row2802-"))
    data = root / "data"
    data.mkdir()
    rng = random.Random(2802)
    write_rows(data / "train.jsonl", rng, 600)
    write_rows(data / "valid.jsonl", rng, 40)
    write_rows(data / "test.jsonl", rng, 4)
    held = [json.loads(line)["text"] for line in open(_held_file(root, rng))]
    result = {"model": model, "bits": bits, "groupSize": group, "iterations": iterations, "learningRate": learning_rate, "heldOutRows": len(held), "seeds": [], "workDirectory": str(root)}
    base_fp, base_q = evaluate(model, None, held, bits, group)
    result["baseUntuned"] = {"fullPrecisionLoss": base_fp, "quantizedLoss": base_q}
    for seed in seeds:
        entry = {"seed": seed}
        for arm, qat in (("A_postTrainingQuantization", None), ("B_qat", {"bits": bits, "groupSize": group})):
            hp = {"method": "sft", "fineTuneType": "lora", "optimizer": "adam", "sequencePacking": False, "iterations": iterations, "batchSize": 4,
                  "learningRate": learning_rate, "numLayers": -1, "rank": 8, "scale": 20.0, "dropout": 0.0, "maxSequenceLength": 128, "stepsPerEval": 1000,
                  "validationBatches": 5, "saveEvery": 1000, "gradientCheckpointing": False, "maskPrompt": False, "seed": seed}
            if qat:
                hp["qat"] = qat
            workdir = root / ("%s-%d" % (arm, seed))
            workdir.mkdir()
            adapter = workdir / "adapter"
            (workdir / "job.json").write_text(json.dumps(arm_job(model, data, adapter, hp)))
            code, events, tail = launch(workdir / "job.json")
            completed = next((e for e in events if e["event"] == "completed"), None)
            mode = next((e for e in events if e["event"] == "mode"), None)
            record = {"returncode": code, "stderrTail": tail if code else "", "finalTrainLoss": (completed or {}).get("finalTrainLoss"),
                      "qatSummary": (mode or {}).get("qat"), "errors": [e for e in events if e["event"] == "error"]}
            if completed:
                fp, q = evaluate(model, str(adapter), held, bits, group)
                record.update({"fullPrecisionLoss": fp, "quantizedLoss": q, "quantizationGap": q - fp})
            entry[arm] = record
        a, b = entry["A_postTrainingQuantization"], entry["B_qat"]
        if "quantizedLoss" in a and "quantizedLoss" in b:
            entry["qatQuantizedLossMinusPtq"] = b["quantizedLoss"] - a["quantizedLoss"]
            entry["gapReduction"] = a["quantizationGap"] - b["quantizationGap"]
            entry["qatBeatPostTrainingQuantization"] = b["quantizedLoss"] < a["quantizedLoss"]
            entry["qatQuantizedVsFullPrecisionTunedA"] = b["quantizedLoss"] - a["fullPrecisionLoss"]
            entry["ptqQuantizedVsFullPrecisionTunedA"] = a["quantizedLoss"] - a["fullPrecisionLoss"]
        result["seeds"].append(entry)
        Path(out).write_text(json.dumps(result, indent=2))
    wins = [s.get("qatBeatPostTrainingQuantization") for s in result["seeds"]]
    result["summary"] = {"seedsRun": len(wins), "qatWins": sum(1 for w in wins if w), "qatBeatPtqOnEverySeed": bool(wins) and all(wins)}
    Path(out).write_text(json.dumps(result, indent=2))
    print(json.dumps(result["summary"]), flush=True)
    return 0 if result["summary"]["qatBeatPtqOnEverySeed"] else 1


def _held_file(root, rng):
    # Held-out rows are freshly drawn combinations that never appear in train.jsonl as exact documents.
    train = {json.loads(line)["text"] for line in open(root / "data" / "train.jsonl")}
    path = root / "held_out.jsonl"
    rows = []
    while len(rows) < 120:
        text = " ".join(sentence(rng) for _ in range(3))
        if text not in train:
            rows.append(text)
    path.write_text("\n".join(json.dumps({"text": r}) for r in rows) + "\n")
    return path


if __name__ == "__main__":
    args = sys.argv
    sys.exit(main(args[1], int(args[2]) if len(args) > 2 else 60, [int(x) for x in (args[3] if len(args) > 3 else "1,2,3").split(",")],
                  int(args[4]) if len(args) > 4 else 4, int(args[5]) if len(args) > 5 else 64, float(args[6]) if len(args) > 6 else 3e-4))
