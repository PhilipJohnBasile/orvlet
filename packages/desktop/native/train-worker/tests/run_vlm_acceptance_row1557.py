# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Real acceptance run for row 1557: negatives, train, export, reload and independent evaluation.

Usage: python3 run_vlm_acceptance_row1557.py <work-dir> <qwen3-vl model dir> [--negatives-only]
Runs the real worker CLI (orvlet_train.py vlm-train / vlm-evaluate) as subprocesses with stdin held
open, the same way Main's runner does. No network; Hugging Face offline mode is forced by the worker.
"""

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORKER = HERE.parent / "orvlet_train.py"
sys.path.insert(0, str(HERE))
from vlm_fixture_row1557 import build_fixture  # noqa: E402

MODELS = Path.home() / ".orvlet" / "models"
HP = {"rank": 8, "alpha": 8, "dropout": 0.0, "learningRate": 0.00005, "iterations": 120, "seed": 1557,
      "maxSequenceLength": 512, "targetModules": None}


def run(command, argument, timeout):
    # The worker treats end-of-input as a stop request (as in Main's runner), so hold the pipe open.
    read_end, write_end = os.pipe()
    process = subprocess.Popen([sys.executable, str(WORKER), command, str(argument)], stdin=read_end,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    os.close(read_end)
    started = time.monotonic()
    try:
        out, err = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        process.kill()
        process.communicate()
        raise
    finally:
        os.close(write_end)
    events = [json.loads(line) for line in out.splitlines() if line.startswith("{")]
    return {"exitCode": process.returncode, "events": events, "seconds": round(time.monotonic() - started, 1),
            "stderrTail": err[-400:]}


def write_job(path, job):
    path.write_text(json.dumps(job), encoding="utf-8")
    return path


def linked_copy(source, destination, skip=()):
    destination.mkdir(parents=True, exist_ok=True)
    for entry in source.iterdir():
        if entry.name in skip or entry.name.startswith("."):
            continue
        link = destination / entry.name
        if not link.exists():
            link.symlink_to(entry)
    return destination


def rewrite_jsonl(src, dst, edit):
    dst.mkdir(parents=True, exist_ok=True)
    for name in ("train.jsonl", "eval-image.jsonl", "eval-text.jsonl"):
        rows = [json.loads(line) for line in (src / name).read_text().splitlines() if line.strip()]
        rows = edit(name, rows)
        (dst / name).write_text("".join(json.dumps(r, sort_keys=True) + "\n" for r in rows), encoding="utf-8")
    if not (dst / "images").exists():
        shutil.copytree(src / "images", dst / "images")
    return dst


def negative(work, name, expected_code, model, data, hp=None):
    adapter = work / ("neg-%s-adapter" % name)
    job = {"modelPath": str(model), "datasetDirectory": str(data), "adapterDirectory": str(adapter),
           "hyperparameters": hp or HP}
    result = run("vlm-train", write_job(work / ("neg-%s.json" % name), job), 120)
    codes = sorted({r["code"] for e in result["events"] if e.get("event") == "error" for r in e.get("rejections", [])})
    return {"case": name, "expectedCode": expected_code, "codes": codes, "exitCode": result["exitCode"],
            "passed": result["exitCode"] == 3 and expected_code in codes and not (adapter / "adapters.safetensors").exists(),
            "seconds": result["seconds"]}


def main():
    work = Path(sys.argv[1]).resolve()
    model = Path(sys.argv[2]).expanduser().resolve()
    negatives_only = "--negatives-only" in sys.argv
    work.mkdir(parents=True, exist_ok=True)
    fixture_seed = int(sys.argv[sys.argv.index("--seed") + 1]) if "--seed" in sys.argv else 1557
    data = build_fixture(work / "data", seed=fixture_seed)
    receipt = {"worker": "orvlet_train.py vlm-train / vlm-evaluate", "model": model.name, "fixtureSeed": fixture_seed,
               "hyperparameters": HP, "negatives": []}

    def first_image_row(rows):
        return next(i for i, r in enumerate(rows) if r["modality"] == "image-text")

    def drop_image(name, rows):
        if name == "train.jsonl":
            i = first_image_row(rows)
            rows[i] = {k: v for k, v in rows[i].items() if k != "image"}
        return rows

    def missing_image_file(name, rows):
        if name == "train.jsonl":
            rows[first_image_row(rows)]["image"] = "images/does-not-exist.png"
        return rows

    def unlicensed(name, rows):
        if name == "train.jsonl":
            i = first_image_row(rows)
            rows[i]["license"] = {"spdx": "LicenseRef-proprietary-scraped", "source": "web scrape"}
            rows[i + 1 if i + 1 < len(rows) else 0].pop("license", None)
        return rows

    def video(name, rows):
        if name == "train.jsonl":
            rows[first_image_row(rows)]["modality"] = "video-text"
        return rows

    def text_only_train(name, rows):
        return [r for r in rows if r["modality"] == "text"] if name == "train.jsonl" else rows

    no_processor = linked_copy(model, work / "model-no-processor", skip=("preprocessor_config.json", "video_preprocessor_config.json"))
    text_model = MODELS / "mlx-community--gemma-3-270m-it-4bit"
    inference_only = MODELS / "HuggingFaceTB--SmolVLM-256M-Instruct"
    cases = [
        ("missing-processor-assets", "missing-processor-assets", no_processor, data, None),
        ("text-only-model", "not-vision-language", text_model, data, None),
        ("inference-only-architecture", "unsupported-architecture", inference_only, data, None),
        ("image-record-without-image", "modality-mismatch", model, rewrite_jsonl(data, work / "d-noimage", drop_image), None),
        ("image-file-missing", "modality-mismatch", model, rewrite_jsonl(data, work / "d-missing", missing_image_file), None),
        ("text-only-train-split", "modality-mismatch", model, rewrite_jsonl(data, work / "d-textonly", text_only_train), None),
        ("unlicensed-data", "unlicensed-data", model, rewrite_jsonl(data, work / "d-unlicensed", unlicensed), None),
        ("video-modality", "unsupported-modality", model, rewrite_jsonl(data, work / "d-video", video), None),
        ("vision-target-module", "unsupported-target-module", model, data, dict(HP, targetModules=["q_proj", "qkv", "merger"])),
    ]
    if "--skip-negatives" in sys.argv:
        cases = []
    for name, code, case_model, case_data, hp in cases:
        if not case_model.exists():
            receipt["negatives"].append({"case": name, "expectedCode": code, "passed": False, "error": "fixture model absent"})
            continue
        receipt["negatives"].append(negative(work, name, code, case_model, case_data, hp))
    if not negatives_only:
        adapter, export = work / "adapter", work / "export"
        for path in (adapter, export):
            shutil.rmtree(path, ignore_errors=True)
        job = {"modelPath": str(model), "datasetDirectory": str(data), "adapterDirectory": str(adapter),
               "exportDirectory": str(export), "replayResponses": "base-model", "hyperparameters": HP}
        train = run("vlm-train", write_job(work / "train-job.json", job), 1500)
        receipt["train"] = {"exitCode": train["exitCode"], "seconds": train["seconds"],
                            "completed": [e for e in train["events"] if e.get("event") == "completed"][-1:],
                            "progressEvents": sum(1 for e in train["events"] if e.get("event") == "progress"),
                            "losses": [round(e["trainLoss"], 4) for e in train["events"] if e.get("event") == "progress"][::10]}
        if train["exitCode"] == 0:
            evaluation = {"modelPath": str(model), "datasetDirectory": str(data), "adapterDirectory": str(export),
                          "reportPath": str(work / "report.json"), "maxNewTokens": 8}
            ev = run("vlm-evaluate", write_job(work / "eval-job.json", evaluation), 900)
            receipt["evaluate"] = {"exitCode": ev["exitCode"], "seconds": ev["seconds"],
                                   "completed": [e for e in ev["events"] if e.get("event") == "completed"][-1:]}
            if (work / "report.json").exists():
                receipt["report"] = {k: v for k, v in json.loads((work / "report.json").read_text()).items() if k != "rows"}
            # Identity mismatch: the same bundle against a model with different processor assets is refused.
            wrong = linked_copy(model, work / "model-other-processor", skip=("preprocessor_config.json",))
            preprocessor = json.loads((model / "preprocessor_config.json").read_text())
            preprocessor["_orvlet_acceptance_marker"] = "different-processor"
            (wrong / "preprocessor_config.json").write_text(json.dumps(preprocessor))
            mismatch = dict(evaluation, modelPath=str(wrong), reportPath=str(work / "mismatch-report.json"))
            mm = run("vlm-evaluate", write_job(work / "eval-mismatch.json", mismatch), 300)
            codes = sorted({r["code"] for e in mm["events"] if e.get("event") == "error" for r in e.get("rejections", [])})
            receipt["identityMismatch"] = {"exitCode": mm["exitCode"], "codes": codes, "passed": mm["exitCode"] == 3 and "identity-mismatch" in codes}
            # Tampered bundle: a flipped byte must fail digest verification before any model loads.
            tampered = work / "export-tampered"
            shutil.rmtree(tampered, ignore_errors=True)
            shutil.copytree(export, tampered)
            raw = bytearray((tampered / "adapters.safetensors").read_bytes())
            raw[-1] ^= 0xFF
            (tampered / "adapters.safetensors").write_bytes(bytes(raw))
            tm = run("vlm-evaluate", write_job(work / "eval-tampered.json", dict(evaluation, adapterDirectory=str(tampered), reportPath=str(work / "t.json"))), 120)
            receipt["tamperedBundle"] = {"exitCode": tm["exitCode"], "passed": tm["exitCode"] == 1 and not (work / "t.json").exists(),
                                         "message": [e.get("message") for e in tm["events"] if e.get("event") == "error"][:1]}
    (work / "receipt.json").write_text(json.dumps(receipt, indent=2, sort_keys=True), encoding="utf-8")
    print(json.dumps({k: v for k, v in receipt.items() if k != "report"}, indent=1)[:6000])
    if "report" in receipt:
        print(json.dumps({k: receipt["report"][k] for k in ("passed", "deltas", "checks", "base", "adapter")}, indent=1))
    ok = all(n.get("passed") for n in receipt["negatives"]) and (negatives_only or receipt.get("report", {}).get("passed"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
