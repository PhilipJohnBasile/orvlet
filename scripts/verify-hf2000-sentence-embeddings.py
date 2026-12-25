#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Exact native sentence encoder numerical/lifecycle gate; Electron acceptance is separate."""

import argparse
import datetime
import errno
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--profile", choices=["orvlet", "checkpoint"], default="orvlet")
    parser.add_argument("--offline-enforced", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.offline:
        if sys.platform != "darwin":
            parser.error("The offline gate requires macOS sandbox-exec")
        policy = '(version 1)(allow default)(deny network*)(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))'
        return subprocess.run(["/usr/bin/sandbox-exec", "-p", policy, sys.executable, str(Path(__file__).resolve())] +
            [v for v in sys.argv[1:] if v != "--offline"] + ["--offline-enforced"], check=False).returncode
    args.output.mkdir(parents=True, exist_ok=True)
    if (args.output / "receipt.json").exists():
        parser.error("Retain previous receipts; choose a fresh output directory")
    module = importlib.util.spec_from_file_location("engine_transport", Path(__file__).with_name("verify-qwen-native-family-acceptance.py"))
    transport = importlib.util.module_from_spec(module)
    module.loader.exec_module(transport)
    reference = json.loads(args.reference.read_text())
    args.fixtures_root = args.output / "fixtures"
    args.cache_home = args.output / "isolated-home"
    args.cache_home.mkdir(exist_ok=True)
    args.timeout, args.total_timeout = 120, 900
    report = {"startedUTC": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "binarySHA256": transport.sha256(args.binary), "referenceSHA256": transport.sha256(args.reference),
        "scope": __doc__, "profile": args.profile, "models": [], "failures": [], "tolerances": {
            "vector": reference["vectorTolerance"], "cosine": reference["cosineTolerance"]}}
    for model in reference["models"]:
        source = Path(model["checkpoint"])
        target = args.fixtures_root / "models" / model["repository"].replace("/", "--")
        for name, expected in model["artifactHashes"].items():
            transport.require(transport.sha256(source / name) == expected, f"Exact checkpoint changed: {name}")
            destination = target / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            if not destination.exists():
                os.link(source / name, destination)
            transport.require(transport.sha256(destination) == expected, f"Fixture checkpoint changed: {name}")
    if args.offline_enforced:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.settimeout(2)
            result = probe.connect_ex(("1.1.1.1", 443))
        transport.require(result in (errno.EPERM, errno.EACCES), "External networking was not denied")
        report["offline"] = {"negativeProbeErrno": result, "scope": "Gate and helper descendants; loopback allowed."}
    engine = transport.Engine(args, report)

    def execute(model, result, label, examples):
        start = time.perf_counter()
        body = {"model": result["model"], "input": [c["text"] for c in examples]}
        if args.profile == "checkpoint":
            body["orvlet"] = {"embedding_profile": "checkpoint"}
        response = engine.http("/v1/embeddings", body)
        if args.profile == "checkpoint":
            transport.require(response.get("orvlet", {}).get("embedding_pipeline") == model["expectedPipeline"],
                "Actual checkpoint pipeline metadata differs")
        transport.require(response["model"] == result["model"], "Selected model identity changed")
        transport.require(len(response["data"]) == len(examples), "Embedding count differs")
        errors = []
        for index, (actual, expected) in enumerate(zip(response["data"], examples)):
            vector = actual["embedding"]
            transport.require(actual["index"] == index and len(vector) == len(expected["vector"]), "Vector shape or ordering differs")
            error = max(abs(a - e) for a, e in zip(vector, expected["vector"]))
            transport.require(error <= reference["vectorTolerance"], f"Fixed vector tolerance exceeded: {error}")
            if args.profile == "orvlet" or model["checkpointNormalize"]:
                transport.require(abs(sum(x * x for x in vector) - 1) <= reference["cosineTolerance"], "Vector normalization differs")
            errors.append(error)
        tokens = sum(c["tokens"] for c in examples)
        transport.require(response["usage"] == {"prompt_tokens": tokens, "total_tokens": tokens}, "Selected pipeline token usage differs")
        similarities = None
        if len(examples) >= 3:
            vectors = [item["embedding"] for item in response["data"]]
            related = sum(a * b for a, b in zip(vectors[0], vectors[1]))
            unrelated = sum(a * b for a, b in zip(vectors[0], vectors[2]))
            expected_related = sum(a * b for a, b in zip(examples[0]["vector"], examples[1]["vector"]))
            expected_unrelated = sum(a * b for a, b in zip(examples[0]["vector"], examples[2]["vector"]))
            raw_scores = None
            if args.profile == "checkpoint" and not model["checkpointNormalize"]:
                raw_scores = {"actual": [related, unrelated], "reference": [expected_related, expected_unrelated]}
                def length(vector):
                    return sum(x * x for x in vector) ** 0.5
                related /= length(vectors[0]) * length(vectors[1])
                unrelated /= length(vectors[0]) * length(vectors[2])
                expected_related /= length(examples[0]["vector"]) * length(examples[1]["vector"])
                expected_unrelated /= length(examples[0]["vector"]) * length(examples[2]["vector"])
            transport.require(abs(related - expected_related) <= reference["cosineTolerance"] and
                abs(unrelated - expected_unrelated) <= reference["cosineTolerance"], "Fixed similarity tolerance exceeded")
            transport.require(related > unrelated + 0.2, "Meaningful paraphrase ranking failed")
            similarities = {"related": related, "unrelated": unrelated, "rawDotScores": raw_scores}
        result["cases"].append({"label": label, "maximumAbsoluteErrors": errors, "endToEndSeconds": time.perf_counter() - start,
            "tokens": tokens, "similarities": similarities, "response": response, "memoryAfter": engine.command("status")["memory"]})

    try:
        engine.start()
        catalog = engine.command("listModels", {"refresh": True})
        entries = catalog if isinstance(catalog, list) else catalog.get("models", [])
        for model in reference["models"]:
            result = {"rank": model["rank"], "repository": model["repository"], "revision": model["revision"],
                "artifactHashes": model["artifactHashes"], "cases": [], "passed": False}
            report["models"].append(result)
            try:
                entry = next(e for e in entries if e["path"].endswith(model["repository"].replace("/", "--")))
                transport.require(entry["kind"] == "embedding", "Checkpoint was not discovered as an embedding encoder")
                result["model"] = entry["id"]
                engine.configure_embedding(entry["id"])
                for repeat in range(2):
                    execute(model, result, f"repeat-{repeat}", model["cases"])
                other = engine.http("/v1/embeddings", {"model": "unselected/model", "input": "hello"}, expected=404)
                result["unselectedRefusal"] = other
                transport.require(engine.command("status")["embeddingModel"] == entry["id"], "Request swapped the selected encoder")
                engine.command("unload")
                transport.require(engine.command("status")["memory"]["reservedBytes"] == 0, "Unloading retained model reservations")
                execute(model, result, "cold-repeat-after-unload", model["cases"][:1])
                result["passed"] = True
            except Exception as error:
                result["failure"] = str(error).replace(engine.token, "[redacted]")
                report["failures"].append({"rank": model["rank"], "message": result["failure"]})
                if engine.process.poll() is not None:
                    break
            print(json.dumps({"rank": result["rank"], "passed": result["passed"], "failure": result.get("failure")}), flush=True)
        transport.require(len(report["models"]) == len(reference["models"]), "A requested checkpoint was not exercised")
    except Exception as error:
        report["failures"].append({"message": str(error).replace(engine.token, "[redacted]")})
    finally:
        engine.close()
        report["exchanges"] = engine.exchanges
        (args.output / "receipt.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print(json.dumps({"models": len(report["models"]), "failures": report["failures"], "engineExitCode": report["engineExitCode"]}))
    return 1 if report["failures"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
