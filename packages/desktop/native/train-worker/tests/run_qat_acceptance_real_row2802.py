# SPDX-License-Identifier: Apache-2.0
"""Row 2802 acceptance run: the quantization gap of QAT versus quantize-after-training on a real full fine-tune.

  ORVLET_ROW2802_MODEL=<mlx bf16 folder> python3 run_qat_acceptance_real_row2802.py <out.json> [iterations] [seeds] [bits] [group]
Run through `lane.sh gpu`. Both arms are full fine-tunes of the same model, data and seed; only `hyperparameters.qat`
differs. Each arm is scored on held-out text at full precision and after mlx-lm's own 4-bit quantizer, so the measured
gap is "how far the exported quantized model fell from its own full-precision tuned model".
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
    solo = ("class _S:\n def rank(self): return 0\n def size(self): return 1\n"
            "mx.distributed.init = lambda *a, **k: _S(); mx.distributed.all_sum = lambda x, *a, **k: x\n")
    code = ("import sys, runpy, mlx.core as mx\n" + solo +
            "sys.path.insert(0, %r); sys.argv = [%r, 'train', %r]; runpy.run_path(%r, run_name='__main__')"
            % (str(WORKER.parent), str(WORKER), str(job_path), str(WORKER)))
    root = Path(job_path).parent
    with open(root / "stdout.txt", "w") as out, open(root / "stderr.txt", "w") as err:
        process = subprocess.Popen([sys.executable, "-c", code], stdin=subprocess.PIPE, stdout=out, stderr=err, text=True)
        process.wait()
    events = [json.loads(line) for line in (root / "stdout.txt").read_text().splitlines() if line.startswith("{")]
    return process.returncode, events, (root / "stderr.txt").read_text()[-700:]


def held_out_loss(model, tokenizer, rows):
    import mlx.core as mx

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

    model, tokenizer, config = load(model_path, return_config=True)
    if adapter:
        weights = mx.load(str(Path(adapter) / "adapters.safetensors"))
        model.load_weights(list(weights.items()), strict=False)
        mx.eval(model.parameters())
    full_precision = held_out_loss(model, tokenizer, held)
    quantized, _ = quantize_model(model, config, group, bits)
    mx.eval(quantized.parameters())
    return full_precision, held_out_loss(quantized, tokenizer, held)


def main(out, iterations=150, seeds=(1, 2, 3), bits=4, group=64, learning_rate=5e-5):
    model = os.environ["ORVLET_ROW2802_MODEL"]
    root = Path(tempfile.mkdtemp(prefix="row2802-accept-"))
    data = root / "data"
    data.mkdir()
    rng = random.Random(2802)
    write_rows(data / "train.jsonl", rng, 600)
    write_rows(data / "valid.jsonl", rng, 40)
    train_texts = {json.loads(line)["text"] for line in open(data / "train.jsonl")}
    held = []
    while len(held) < 120:
        text = " ".join(sentence(rng) for _ in range(3))
        if text not in train_texts:
            held.append(text)
    result = {"model": model, "bits": bits, "groupSize": group, "iterations": iterations, "learningRate": learning_rate,
              "fineTuneType": "full", "heldOutRows": len(held), "seeds": [], "workDirectory": str(root)}
    for seed in seeds:
        entry = {"seed": seed}
        for arm, qat in (("A_postTrainingQuantization", None), ("B_qat", {"bits": bits, "groupSize": group})):
            hp = {"method": "sft", "fineTuneType": "full", "optimizer": "adam", "sequencePacking": False,
                  "iterations": iterations, "batchSize": 4, "learningRate": learning_rate, "numLayers": -1,
                  "rank": 8, "scale": 20.0, "dropout": 0.0, "maxSequenceLength": 128, "stepsPerEval": iterations,
                  "validationBatches": 2, "saveEvery": iterations, "gradientCheckpointing": False, "maskPrompt": False, "seed": seed}
            if qat:
                hp["qat"] = qat
            workdir = root / ("%s-%d" % (arm, seed))
            workdir.mkdir()
            adapter = workdir / "adapter"
            job = {"modelPath": model, "dataDirectory": str(data), "adapterDirectory": str(adapter), "iterations": iterations,
                   "saveEvery": iterations, "hyperparameters": hp}
            (workdir / "job.json").write_text(json.dumps(job))
            started = time.time()
            code, events, tail = launch(workdir / "job.json")
            completed = next((event for event in events if event["event"] == "completed"), None)
            mode = next((event for event in events if event["event"] == "mode"), None)
            record = {"returncode": code, "seconds": round(time.time() - started, 1), "stderrTail": tail if code else "",
                      "finalTrainLoss": (completed or {}).get("finalTrainLoss"), "qat": (mode or {}).get("qat"),
                      "errors": [event for event in events if event["event"] == "error"]}
            if completed and (adapter / "adapters.safetensors").is_file():
                fp, q = evaluate(model, adapter, held, bits, group)
                record.update({"fullPrecisionLoss": fp, "quantizedLoss": q, "quantizationGap": q - fp})
            entry[arm] = record
            Path(out).write_text(json.dumps(result, indent=2))
        a, b = entry["A_postTrainingQuantization"], entry["B_qat"]
        if "quantizationGap" in a and "quantizationGap" in b:
            entry["qatGapSmaller"] = b["quantizationGap"] < a["quantizationGap"]
            entry["gapReduction"] = a["quantizationGap"] - b["quantizationGap"]
            entry["qatQuantizedLossMinusPtq"] = b["quantizedLoss"] - a["quantizedLoss"]
        result["seeds"].append(entry)
    wins = [seed.get("qatGapSmaller") for seed in result["seeds"]]
    result["summary"] = {"seedsRun": len(wins), "qatGapSmallerOn": sum(1 for win in wins if win),
                         "qatGapSmallerOnEverySeed": bool(wins) and all(wins)}
    Path(out).write_text(json.dumps(result, indent=2))
    print(json.dumps(result["summary"]), flush=True)
    return 0 if result["summary"]["qatGapSmallerOnEverySeed"] else 1


if __name__ == "__main__":
    args = sys.argv
    sys.exit(main(args[1], int(args[2]) if len(args) > 2 else 150,
                  [int(value) for value in (args[3] if len(args) > 3 else "1,2,3").split(",")],
                  int(args[4]) if len(args) > 4 else 4, int(args[5]) if len(args) > 5 else 64))
