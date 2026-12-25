#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Compare all frozen SST-2 validation rows with original CPU and native classifiers."""

import argparse
import datetime
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import statistics
import subprocess
import sys
import time

DATASET_REVISION = "8d51e7e4887a4caaa95b3fbebbf53c0490b58bbb"
DATASET_SHA256 = "fb00fe008f6828f86ba2beda8415a4cf5da0c884f21c5f238c87131b5aa19529"
MODEL_REVISION = "714eb0fa89d2f80546fda750413ed43d93601a13"
MODEL_ID = "distilbert/distilbert-base-uncased-finetuned-sst-2-english"


def sha256(path):
    with Path(path).open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("binary", "reference", "dataset", "original-checkpoint", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--offline-enforced", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.offline:
        policy = '(version 1)(allow default)(deny network*)(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))'
        return subprocess.run(["/usr/bin/sandbox-exec", "-p", policy, sys.executable, str(Path(__file__).resolve())] +
            [a for a in sys.argv[1:] if a != "--offline"] + ["--offline-enforced"], check=False).returncode
    args.output.mkdir(parents=True, exist_ok=False)
    report = {"startedUTC": datetime.datetime.now(datetime.timezone.utc).isoformat(), "passed": False,
        "dataset": {"repository": "stanfordnlp/sst2", "revision": DATASET_REVISION, "split": "validation",
                    "sha256": sha256(args.dataset), "licenseInDatasetCard": "unknown"},
        "binarySHA256": sha256(args.binary), "referenceSHA256": sha256(args.reference),
        "rows": [], "failures": [], "scope": "Published validation set; helper API, not a separate app or accelerator gate."}
    engine = None
    try:
        if args.offline_enforced:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
                probe.settimeout(2)
                denied = probe.connect_ex(("1.1.1.1", 443))
            assert denied in (errno.EPERM, errno.EACCES), "External networking was not denied"
            report["offline"] = {"negativeProbeErrno": denied}
        assert report["dataset"]["sha256"] == DATASET_SHA256, "Dataset bytes changed"
        os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", TOKENIZERS_PARALLELISM="false")
        import pyarrow
        import pyarrow.parquet as pq
        import torch
        import transformers
        from transformers import AutoModelForSequenceClassification, AutoTokenizer

        torch.set_num_threads(1)
        reference = json.loads(args.reference.read_text())
        fixture = next(m for m in reference["models"] if m["rank"] == 135)
        assert fixture["repository"] == MODEL_ID and fixture["revision"] == MODEL_REVISION
        for folder, hashes in [(args.original_checkpoint, fixture["originalArtifactHashes"]),
                               (Path(fixture["checkpoint"]), fixture["artifactHashes"])]:
            for name, digest in hashes.items():
                assert sha256(folder / name) == digest, "Artifact changed: " + name
        report["model"] = {k: fixture[k] for k in ("rank", "repository", "revision", "originalArtifactHashes", "artifactHashes")}
        report["referenceRuntime"] = {"torch": torch.__version__, "transformers": transformers.__version__,
            "pyarrow": pyarrow.__version__, "device": "cpu", "dtype": "float32", "attention": "eager", "threads": 1}
        report["tolerances"] = {"logit": reference["tolerance"], "probability": reference["probabilityTolerance"]}
        tokenizer = AutoTokenizer.from_pretrained(args.original_checkpoint, local_files_only=True, trust_remote_code=False)
        model, loading = AutoModelForSequenceClassification.from_pretrained(args.original_checkpoint,
            local_files_only=True, trust_remote_code=False, use_safetensors=True, dtype=torch.float32,
            attn_implementation="eager", output_loading_info=True)
        assert not any(loading.values()), "Original checkpoint did not load exactly"
        model.eval()
        rows = pq.read_table(args.dataset).to_pylist()
        assert len(rows) == 872 and [row["idx"] for row in rows] == list(range(872)), "Validation scope changed"
        spec = importlib.util.spec_from_file_location("transport", Path(__file__).with_name("verify-qwen-native-family-acceptance.py"))
        transport = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(transport)
        args.fixtures_root, args.cache_home = args.output, args.output / "isolated-home"
        args.cache_home.mkdir()
        args.timeout, args.total_timeout = 120, 1800
        engine = transport.Engine(args, report)
        engine.start()
        for row in rows:
            tokens = tokenizer(row["sentence"], return_tensors="pt", padding=False, truncation=False)
            inputs = {k: v for k, v in tokens.items() if k in ("input_ids", "attention_mask")}
            started = time.perf_counter()
            with torch.inference_mode():
                logits = model(**inputs).logits[0]
                probabilities = logits.softmax(-1)
            cpu_seconds = time.perf_counter() - started
            started = time.perf_counter()
            actual = engine.http("/v1/encoder/predict", {"model": "bert-task:" + fixture["checkpoint"],
                "task": "classify", "text": row["sentence"]})
            native_seconds = time.perf_counter() - started
            predicted = actual["predictions"]
            expected_index = int(logits.argmax())
            logit_error = max(abs(p["logit"] - float(logits[p["index"]])) for p in predicted)
            probability_error = max(abs(p["probability"] - float(probabilities[p["index"]])) for p in predicted)
            ids = tokens["input_ids"][0].tolist()
            checks = {"tokens": actual["input_ids"] == ids,
                "labels": sorted((p["index"], p["label"]) for p in predicted) == sorted(model.config.id2label.items()),
                "semantics": actual["classification_mode"] == "single-label",
                "argmax": predicted[0]["index"] == expected_index,
                "logits": logit_error <= reference["tolerance"],
                "probabilities": probability_error <= reference["probabilityTolerance"]}
            report["rows"].append({"index": row["idx"], "sentenceSHA256": hashlib.sha256(row["sentence"].encode()).hexdigest(),
                "inputTokens": len(ids), "gold": row["label"], "referencePrediction": expected_index,
                "nativePrediction": predicted[0]["index"], "maximumLogitError": logit_error,
                "maximumProbabilityError": probability_error, "referenceForwardSeconds": cpu_seconds,
                "nativeHTTPSeconds": native_seconds, "checks": checks})
            if not all(checks.values()):
                report["failures"].append({"index": row["idx"], "checks": checks})
            if (row["idx"] + 1) % 100 == 0:
                print(json.dumps({"completed": row["idx"] + 1, "failures": len(report["failures"])}), flush=True)
        engine.command("unload")
        report["memoryAfterUnload"] = engine.command("status")["memory"]
        assert report["memoryAfterUnload"]["reservedBytes"] == 0, "Model reservation leaked"
        result = report["rows"]
        report["metrics"] = {}
        for key in ("referencePrediction", "nativePrediction"):
            confusion = [[sum(r["gold"] == gold and r[key] == pred for r in result) for pred in (0, 1)] for gold in (0, 1)]
            report["metrics"][key] = {"correct": sum(r[key] == r["gold"] for r in result), "total": len(result),
                "accuracy": sum(r[key] == r["gold"] for r in result) / len(result), "confusionGoldRowsPredictedColumns": confusion}
        report["metrics"]["agreement"] = sum(r["referencePrediction"] == r["nativePrediction"] for r in result) / len(result)
        for key in ("referenceForwardSeconds", "nativeHTTPSeconds"):
            values = sorted(r[key] for r in result)
            report["metrics"][key] = {"median": statistics.median(values), "p95": values[int(.95 * (len(values) - 1))], "maximum": max(values)}
        report["passed"] = not report["failures"]
    except Exception as error:
        report["error"] = str(error).replace(engine.token, "[redacted]") if engine else str(error)
        raise
    finally:
        if engine:
            engine.close()
        report["finishedUTC"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        (args.output / "receipt.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print(json.dumps({"passed": report["passed"], "metrics": report["metrics"]}, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
