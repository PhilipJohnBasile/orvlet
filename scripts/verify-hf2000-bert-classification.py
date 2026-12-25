#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Native encoder classification/discriminator numerical and lifecycle gate; app evidence is separate."""

import argparse
import datetime
import errno
import importlib.util
import json
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--offline-enforced", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.offline:
        policy = '(version 1)(allow default)(deny network*)(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))'
        return subprocess.run(["/usr/bin/sandbox-exec", "-p", policy, sys.executable, str(Path(__file__).resolve())] +
            [a for a in sys.argv[1:] if a != "--offline"] + ["--offline-enforced"], check=False).returncode
    args.output.mkdir(parents=True, exist_ok=True)
    if (args.output / "receipt.json").exists():
        parser.error("Use a fresh output directory to preserve earlier evidence")
    spec = importlib.util.spec_from_file_location("engine_transport", Path(__file__).with_name("verify-qwen-native-family-acceptance.py"))
    transport = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(transport)
    reference = json.loads(args.reference.read_text())
    args.fixtures_root = args.output
    args.cache_home = args.output / "isolated-home"
    args.cache_home.mkdir(exist_ok=True)
    args.timeout, args.total_timeout = 120, 1800
    report = {"startedUTC": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "binarySHA256": transport.sha256(args.binary), "referenceSHA256": transport.sha256(args.reference),
        "models": [], "failures": [], "scope": "Native helper only; actual app and complete accelerator review remain separate."}
    if args.offline_enforced:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.settimeout(2)
            result = probe.connect_ex(("1.1.1.1", 443))
        transport.require(result in (errno.EPERM, errno.EACCES), "External networking was not denied")
        report["offline"] = {"negativeProbeErrno": result}
    engine = transport.Engine(args, report)

    def execute(model, case, result, label):
        start = time.perf_counter()
        actual = engine.http("/v1/encoder/predict", {"model": "bert-task:" + model["checkpoint"], "task": model.get("task", "classify"), "text": case["text"],
            **({"text_pair": case["text_pair"]} if "text_pair" in case else {})})
        transport.require(actual["model"] == "bert-task:" + model["checkpoint"] and actual["task"] == model.get("task", "classify"), "Wrong task/model identity")
        if model.get("task", "classify") == "classify":
            transport.require(actual["classification_mode"] == model["classification_mode"], "Probability semantics changed")
        else:
            transport.require("classification_mode" not in actual, "Unexpected classifier semantics")
        for key in ["input_ids", "token_type_ids"]:
            transport.require(actual[key] == case[key], "Original tokenizer mismatch: " + key)
        transport.require(actual["usage"] == {"prompt_tokens": len(case["input_ids"]), "total_tokens": len(case["input_ids"])}, "Incorrect token accounting")
        identity_keys = ["index", "label"] if model.get("task", "classify") == "classify" else ["position", "token_id", "token", "special"]
        transport.require([[x[k] for k in identity_keys] for x in actual["predictions"]] ==
            [[x[k] for k in identity_keys] for x in case["predictions"]], "Original prediction identity or order mismatch")
        logit_error = max(abs(a["logit"] - b["logit"]) for a, b in zip(actual["predictions"], case["predictions"]))
        probability_error = max(abs(a["probability"] - b["probability"]) for a, b in zip(actual["predictions"], case["predictions"]))
        transport.require(logit_error <= reference["tolerance"], f"Fixed logit tolerance exceeded: {logit_error}")
        transport.require(probability_error <= reference["probabilityTolerance"], f"Fixed probability tolerance exceeded: {probability_error}")
        status = engine.command("status")
        transport.require(status["memory"]["reservedBytes"] == 0, "Task leaked a model/scratch reservation")
        result["cases"].append({"label": label, "response": actual, "maximumLogitError": logit_error,
            "maximumProbabilityError": probability_error, "endToEndSeconds": time.perf_counter() - start,
            "memoryAfter": status["memory"]})

    try:
        engine.start()
        for model in reference["models"]:
            result = {"rank": model["rank"], "repository": model["repository"], "revision": model["revision"],
                "artifactHashes": model["artifactHashes"], "cases": [], "refusals": [], "passed": False}
            report["models"].append(result)
            try:
                checkpoint = Path(model["checkpoint"])
                transport.require({p.name: transport.sha256(p) for p in checkpoint.iterdir() if p.is_file()} == model["artifactHashes"], "Reference assets changed")
                for repeat in range(2):
                    for index, case in enumerate(model["cases"]):
                        execute(model, case, result, f"repeat-{repeat}-case-{index}")
                selector = "bert-task:" + model["checkpoint"]
                for patch in [{"text": "city " * 600}, {"top_k": 2}, {"text_pair": "   "}, {"text": ""}]:
                    result["refusals"].append(engine.http("/v1/encoder/predict",
                        {"model": selector, "task": model.get("task", "classify"), "text": "Test.", **patch}, expected=400))
                engine.command("unload")
                execute(model, model["cases"][0], result, "repeat-after-unload")
                identity = str(uuid.uuid4())
                stopped = {}
                def pending():
                    body = {"model": selector, "task": model.get("task", "classify"), "text": model["cases"][-1]["text"]}
                    request = urllib.request.Request(engine.endpoint + "/v1/encoder/predict", json.dumps(body).encode(),
                        {"Authorization": "Bearer " + engine.token, "Content-Type": "application/json", "x-mtplx-request-id": identity}, method="POST")
                    try:
                        response = urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=args.timeout)
                    except urllib.error.HTTPError as error:
                        response = error
                    with response:
                        stopped.update({"status": response.status, "response": json.loads(response.read())})
                thread = threading.Thread(target=pending, daemon=True)
                thread.start()
                deadline = time.monotonic() + 5
                acknowledgement = None
                while time.monotonic() < deadline:
                    acknowledgement = engine.http("/v1/mtplx/cancel/" + identity, {})
                    if acknowledgement.get("cancelled"):
                        break
                    time.sleep(0.005)
                thread.join(timeout=args.timeout)
                transport.require(not thread.is_alive() and acknowledgement and acknowledgement.get("cancelled") and stopped.get("status") == 499,
                    "Cancellation did not finish the registered request with 499")
                result["cancellation"] = {"acknowledgement": acknowledgement, **stopped}
                execute(model, model["cases"][0], result, "repeat-after-cancellation")
                result["passed"] = True
            except Exception as error:
                result["failure"] = str(error).replace(engine.token, "[redacted]")
                report["failures"].append({"rank": model["rank"], "message": result["failure"]})
            print(json.dumps({"rank": result["rank"], "passed": result["passed"], "failure": result.get("failure")}), flush=True)
    finally:
        engine.close()
        report["exchanges"] = engine.exchanges
        (args.output / "receipt.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    return 1 if report["failures"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
