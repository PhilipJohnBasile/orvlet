#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Exact-checkpoint native API gate. Installed-app and GPU-capture review are separate."""

import argparse
import datetime
import errno
import importlib.util
import json
import math
import re
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import urllib.error
import uuid

def load_reference_module():
    spec = importlib.util.spec_from_file_location("original_bert_task_reference", Path(__file__).with_name("reference-hf2000-bert-tasks.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


original = load_reference_module()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def validate_case(case, metadata, predictions=True):
    require(isinstance(case, dict) and case.get("task") in ("fill-mask", "next-sentence")
            and isinstance(case.get("text"), str) and case["text"].strip(), "Invalid original task/text")
    ids, segments = case.get("input_ids"), case.get("token_type_ids")
    require(isinstance(ids, list) and 3 <= len(ids) <= 512
            and all(original.integer(value) and 0 <= value < metadata.get("vocabulary", 262144) for value in ids), "Invalid original full input IDs")
    require(isinstance(segments, list) and len(segments) == len(ids)
            and all(original.integer(value) and value in (0, 1) for value in segments), "Invalid original segment IDs")
    attention = case.get("attention_mask", [1] * len(ids))
    require(isinstance(attention, list) and len(attention) == len(ids)
            and all(original.integer(value) and value == 1 for value in attention), "Original input padding changed")
    if "expectedInputTokens" in case:
        require(original.integer(case["expectedInputTokens"]) and case["expectedInputTokens"] == len(ids), "Declared original input length changed")
    if case["task"] == "fill-mask":
        require(case.get("text_pair") is None and all(value == 0 for value in segments)
                and original.integer(case.get("top_k")) and 1 <= case["top_k"] <= 50, "Invalid original MLM request")
        mask = metadata.get("maskTokenId")
        positions = [index for index, token in enumerate(ids) if token == mask] if mask is not None else None
        if positions is not None:
            require(1 <= len(positions) <= 8, "Invalid original mask count")
            if "expectedMaskCount" in case:
                require(len(positions) == case["expectedMaskCount"], "Declared original mask count changed")
        if not predictions:
            return
        masks = case.get("predictions")
        require(isinstance(masks, list) and 1 <= len(masks) <= 8, "Incomplete original mask predictions")
        actual_positions = [item.get("position") for item in masks if isinstance(item, dict)]
        require(len(actual_positions) == len(masks) and all(original.integer(value) and 0 <= value < len(ids) for value in actual_positions)
                and actual_positions == sorted(set(actual_positions))
                and (positions is None or actual_positions == positions), "Original mask positions changed")
        for item in masks:
            candidates = item.get("candidates")
            require(isinstance(candidates, list) and len(candidates) == case["top_k"], "Incomplete original top-k candidates")
            for candidate in candidates:
                require(isinstance(candidate, dict) and original.integer(candidate.get("token_id"))
                        and 0 <= candidate["token_id"] < metadata.get("vocabulary", 262144)
                        and isinstance(candidate.get("token"), str) and isinstance(candidate.get("text"), str)
                        and number(candidate.get("logit")) and number(candidate.get("probability"))
                        and 0 <= candidate["probability"] <= 1, "Invalid original MLM candidate")
            indices = [candidate["token_id"] for candidate in candidates]
            require(len(indices) == len(set(indices)) and candidates == sorted(candidates, key=lambda candidate: (-candidate["probability"], candidate["token_id"])),
                    "Original top-k ordering or ties changed")
            require(sum(candidate["probability"] for candidate in candidates) <= 1.00001, "Original MLM probability mass changed")
    else:
        require(isinstance(case.get("text_pair"), str) and case["text_pair"].strip()
                and case.get("top_k") is None and segments[0] == 0 and segments[-1] == 1
                and segments == sorted(segments), "Invalid original NSP pair")
        items = case.get("predictions")
        require(isinstance(items, list) and len(items) == 2, "Incomplete original NSP predictions")
        for item in items:
            require(isinstance(item, dict) and original.integer(item.get("index")) and item["index"] in (0, 1)
                    and item.get("label") == ["IsNext", "NotNext"][item["index"]]
                    and number(item.get("logit")) and number(item.get("probability")) and 0 <= item["probability"] <= 1,
                    "Invalid original NSP result")
        require({item["index"] for item in items} == {0, 1}
                and items == sorted(items, key=lambda item: (-item["probability"], item["index"]))
                and abs(sum(item["probability"] for item in items) - 1) <= original.PROBABILITY_TOLERANCE,
                "Original NSP probability semantics changed")


def validate_reference(reference):
    require(isinstance(reference, dict), "Original reference must be an object")
    identity = (reference.get("repository"), reference.get("revision"))
    legacy = "rank" not in reference and identity == original.FROZEN[6]
    rank = reference.get("rank", 6 if legacy else None)
    require(original.integer(rank) and rank in original.FROZEN and identity == original.FROZEN[rank], "Original frozen mapping changed")
    require(reference.get("tolerance") == original.TOLERANCE and reference.get("probabilityTolerance") == original.PROBABILITY_TOLERANCE,
            "Fixed original 0.001/0.00001 numerical tolerances cannot change")
    artifacts = reference.get("artifactHashes")
    require(isinstance(artifacts, dict) and {"model.safetensors", "config.json", "tokenizer.json", "tokenizer_config.json"}.issubset(artifacts),
            "Complete original artifact identities are required")
    for name, digest in artifacts.items():
        require(isinstance(name, str) and name not in ("", ".", "..") and Path(name).name == name and "/" not in name and "\\" not in name
                and isinstance(digest, str) and re.fullmatch(r"[0-9a-f]{64}", digest), "Invalid original artifact identity")
    metadata = reference.get("reference")
    require(isinstance(metadata, dict) and metadata.get("device") == "cpu"
            and metadata.get("dtype") == "float32", "Original CPU float32 reference metadata is required")
    if not legacy:
        require(metadata.get("publicClass") == "BertForPreTraining" and metadata.get("device") == "cpu"
                and metadata.get("dtype") == "float32" and metadata.get("attention") == "eager"
                and metadata.get("maximumTokens") == 512 and original.integer(metadata.get("vocabulary"))
                and metadata["vocabulary"] == original.FROZEN_VOCABULARY[rank] and original.integer(metadata.get("maskTokenId"))
                and 0 <= metadata["maskTokenId"] < metadata["vocabulary"], "Complete original public CPU reference graph changed")
        tensor_review = reference.get("tensorReview", {})
        require(tensor_review.get("completeOriginalMLMPoolerNSP") is True and tensor_review.get("allOriginalTensorsEqual") is True,
                "Original complete tensor equality review is required")
    cases = reference.get("cases")
    require(isinstance(cases, list) and cases, "Original reference cases are required")
    for case in cases:
        validate_case(case, metadata)
    if not legacy:
        names = [case.get("name") for case in cases]
        require(set(names) == {"single-mask", "multiple-masks", "unicode-accents", "original-casing", "sentence-pair-0",
                "sentence-pair-1", "eight-masks-full-window", "complete-window"} and len(names) == 8, "Complete original multilingual batch is required")
        for name, count in (("eight-masks-full-window", 8), ("complete-window", 1)):
            case = next(item for item in cases if item["name"] == name)
            require(len(case["input_ids"]) == 512 and len(case["predictions"]) == count, "Original full-window coverage changed")
        cancellation = reference.get("cancellationCase")
        validate_case(cancellation, metadata, predictions=False)
        require(cancellation["task"] == "fill-mask" and len(cancellation["input_ids"]) == 512
                and cancellation["input_ids"].count(metadata["maskTokenId"]) == 8 and cancellation["top_k"] == 50,
                "Original full-window eight-mask cancellation case is required")
    return {"rank": rank, "legacy": legacy, "metadata": metadata}


def validate_response(value, case, selector):
    require(isinstance(value, dict) and value.get("object") == "encoder_prediction"
            and value.get("task") == case["task"] and value.get("model") == selector, "Native task/model identity changed")
    require(isinstance(value.get("input_ids"), list) and isinstance(value.get("token_type_ids"), list)
            and all(original.integer(item) for item in value["input_ids"] + value["token_type_ids"])
            and value["input_ids"] == case["input_ids"] and value["token_type_ids"] == case["token_type_ids"],
            "Native complete tokenizer IDs or segments differ")
    usage = value.get("usage")
    require(isinstance(usage, dict) and all(original.integer(item) for item in usage.values())
            and usage == {"prompt_tokens": len(case["input_ids"]), "total_tokens": len(case["input_ids"])}, "Native complete token usage changed")
    predictions = value.get("predictions")
    require(isinstance(predictions, list) and len(predictions) == len(case["predictions"]), "Native prediction count changed")
    errors, probability_errors = [], []
    for actual, expected in zip(predictions, case["predictions"]):
        require(isinstance(actual, dict), "Native prediction must be an object")
        if case["task"] == "fill-mask":
            require(actual.get("position") == expected["position"] and original.integer(actual.get("position")), "Native mask position changed")
            candidates = actual.get("candidates")
            require(isinstance(candidates, list) and len(candidates) == len(expected["candidates"]), "Native full top-k count changed")
            pairs = zip(candidates, expected["candidates"])
        else:
            pairs = [(actual, expected)]
        for item, target in pairs:
            require(isinstance(item, dict) and original.integer(item.get("token_id" if case["task"] == "fill-mask" else "index")),
                    "Native candidate must have an integer original identity")
            for key in (("token_id", "token", "text") if case["task"] == "fill-mask" else ("index", "label")):
                require(item.get(key) == target[key], "Native original candidate identity/order/decoding changed: " + key)
            require(number(item.get("logit")) and number(item.get("probability")) and 0 <= item["probability"] <= 1,
                    "Native output is not a finite logit/probability")
            errors.append(abs(item["logit"] - target["logit"]))
            probability_errors.append(abs(item["probability"] - target["probability"]))
    require(errors and max(errors) <= original.TOLERANCE, "Fixed original logit tolerance exceeded")
    require(max(probability_errors) <= original.PROBABILITY_TOLERANCE, "Fixed original probability tolerance exceeded")
    return {"maximumAbsoluteError": max(errors), "maximumProbabilityError": max(probability_errors)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--offline-enforced", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Retain previous receipts; choose a fresh output directory")
    if args.offline:
        if sys.platform != "darwin":
            parser.error("The offline gate requires macOS sandbox-exec")
        policy = '(version 1)(allow default)(deny network*)(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))'
        return subprocess.run(["/usr/bin/sandbox-exec", "-p", policy, sys.executable, str(Path(__file__).resolve())] +
            [value for value in sys.argv[1:] if value != "--offline"] + ["--offline-enforced"], check=False).returncode
    args.output.mkdir(parents=True, exist_ok=True)
    if (args.output / "receipt.json").exists():
        parser.error("Retain previous receipts; choose a fresh output directory")
    module = importlib.util.spec_from_file_location("engine_transport", Path(__file__).with_name("verify-qwen-native-family-acceptance.py"))
    transport = importlib.util.module_from_spec(module)
    module.loader.exec_module(transport)
    reference = json.loads(args.reference.read_text())
    reviewed = validate_reference(reference)
    args.fixtures_root = args.output
    args.cache_home = args.output / "isolated-home"
    args.cache_home.mkdir(exist_ok=True)
    args.timeout, args.total_timeout = 120, 900
    report = {"startedUTC": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "rank": reviewed["rank"], "legacyReference": reviewed["legacy"],
        "repository": reference["repository"], "revision": reference["revision"],
        "tolerance": original.TOLERANCE, "probabilityTolerance": original.PROBABILITY_TOLERANCE,
        "binarySHA256": transport.sha256(args.binary), "referenceSHA256": transport.sha256(args.reference),
        "cases": [], "refusals": [], "failures": [],
        "scope": "Exact native helper task/accuracy/lifecycle gate; installed-app and accelerator evidence remain separate."}
    hashes = {p.name: transport.sha256(p) for p in args.checkpoint.iterdir() if p.is_file()}
    transport.require(hashes == reference["artifactHashes"], "Exact reference artifacts changed")
    report["artifactHashes"] = hashes
    if args.offline_enforced:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.settimeout(2)
            result = probe.connect_ex(("1.1.1.1", 443))
        transport.require(result in (errno.EPERM, errno.EACCES), "External networking was not denied")
        report["offline"] = {"negativeProbeErrno": result, "policy": "External networking denied to gate and helper descendants; loopback allowed."}
    engine = transport.Engine(args, report)
    selector = "bert-task:" + str(args.checkpoint.resolve())

    def memory_after():
        memory = engine.command("status")["memory"]
        require(original.integer(memory.get("reservedBytes")) and memory["reservedBytes"] == 0, "Native task retained reservations")
        return memory

    def execute(case, label):
        body = {key: case[key] for key in ("task", "text", "text_pair", "top_k") if key in case}
        body["model"] = selector
        start = time.perf_counter()
        value = engine.http("/v1/encoder/predict", body)
        elapsed = time.perf_counter() - start
        comparison = validate_response(value, case, selector)
        status = memory_after()
        report["cases"].append({"label": label, "task": case["task"], **comparison, "endToEndSeconds": elapsed,
            "memoryAfter": status, "response": value})

    try:
        engine.start()
        for repeat in range(2):
            for index, case in enumerate(reference["cases"]):
                execute(case, f"repeat-{repeat}-case-{index}")
        for body in [
            {"task": "fill-mask", "text": "No missing words", "top_k": 5},
            {"task": "fill-mask", "text": "[MASK] " * 9, "top_k": 5},
            {"task": "fill-mask", "text": "city " * 512 + "[MASK]", "top_k": 5},
            {"task": "fill-mask", "text": "[MASK]", "top_k": True},
            {"task": "next-sentence", "text": "first", "text_pair": "second", "top_k": 2},
            {"task": "next-sentence", "text": "first"},
            {"task": "fill-mask", "text": "[MASK]", "top_k": 0},
            {"task": "fill-mask", "text": "[MASK]", "top_k": 51},
            {"task": "fill-mask", "text": "[MASK]", "top_k": 1.5},
            {"task": "fill-mask", "text": 42},
            {"task": "fill-mask", "text": "[MASK]", "text_pair": "second"},
            {"task": "fill-mask", "text": "x" * 65537 + "[MASK]"},
            {"task": "fill-mask", "text": "[MASK]", "unsupported": True},
        ]:
            failure = engine.http("/v1/encoder/predict", {"model": selector, **body}, expected=400)
            report["refusals"].append({"request": body, "response": failure, "memoryAfter": memory_after()})
        engine.command("unload")
        report["memoryAfterUnload"] = memory_after()
        execute(reference["cases"][0], "repeat-after-unload")
        identity = str(uuid.uuid4())
        case = reference.get("cancellationCase", reference["cases"][-1])
        body = {"model": selector, "task": "fill-mask", "text": case["text"], "top_k": 50}
        stopped = {}
        def pending():
            request = urllib.request.Request(engine.endpoint + "/v1/encoder/predict", json.dumps(body, allow_nan=False).encode(),
                {"Authorization": "Bearer " + engine.token, "Content-Type": "application/json", "x-mtplx-request-id": identity}, method="POST")
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            try:
                try:
                    response = opener.open(request, timeout=args.timeout)
                except urllib.error.HTTPError as error:
                    response = error
                with response:
                    raw = response.read(16 * 1024 * 1024 + 1)
                    require(len(raw) <= 16 * 1024 * 1024, "Cancelled response exceeds acceptance limit")
                    stopped.update({"status": response.status, "response": json.loads(raw)})
            except Exception as error:
                stopped["error"] = str(error).replace(engine.token, "[redacted]")
        thread = threading.Thread(target=pending, daemon=True)
        thread.start()
        deadline = time.monotonic() + 5
        acknowledgement = None
        while thread.is_alive() and time.monotonic() < deadline:
            acknowledgement = engine.http("/v1/mtplx/cancel/" + identity, {})
            if acknowledgement.get("cancelled"):
                break
            time.sleep(0.005)
        thread.join(timeout=args.timeout)
        report["cancellation"] = {"acknowledgement": acknowledgement, **stopped, "threadFinished": not thread.is_alive()}
        transport.require(not thread.is_alive(), "Cancelled request did not finish")
        transport.require(acknowledgement and acknowledgement.get("cancelled"), "Cancellation did not address the registered prediction request")
        transport.require(stopped.get("status") == 499, f"Cancellation allowed a late success: {stopped}")
        report["cancellation"]["memoryAfter"] = memory_after()
        execute(reference["cases"][0], "repeat-after-cancellation")
        require(original.hashes(args.checkpoint) == hashes, "Original artifacts changed during native execution")
        report["artifactHashesAfter"] = hashes
    except Exception as error:
        report["failures"].append({"type": type(error).__name__, "message": str(error).replace(engine.token, "[redacted]")})
    finally:
        engine.close()
        report["exchanges"] = engine.exchanges
        (args.output / "receipt.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print(json.dumps({"cases": len(report["cases"]), "refusals": len(report["refusals"]), "failures": report["failures"], "engineExitCode": report["engineExitCode"]}))
    return 1 if report["failures"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
