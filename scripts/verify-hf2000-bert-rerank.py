#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Exact-checkpoint helper gate; app and accelerator evidence remain separate."""

import argparse
import datetime
import errno
import importlib.util
import json
import math
from pathlib import Path
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


original = load_module("original_bert_rerank_reference", "reference-hf2000-bert-rerank.py")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def validate_reference(reference):
    """Reject changed identity and score semantics before starting a helper."""
    require(isinstance(reference, dict), "Reference must be an object")
    identity = (reference.get("repository"), reference.get("revision"))
    legacy = "activation" not in reference and identity == original.FROZEN[2]
    rank = reference.get("rank", 2 if legacy else None)
    require(integer(rank) and rank in original.FROZEN and identity == original.FROZEN[rank],
            "Reference rank, repository and revision must match the frozen original")
    require(reference.get("tolerance") == original.TOLERANCE, "Original 0.001 tolerance cannot change")
    mode = "identity" if legacy else reference.get("activation")
    require(isinstance(mode, str) and mode in original.SCORING, "State supported original activation")
    require(reference.get("scoring", original.SCORING[mode] if legacy else None) == original.SCORING[mode],
            "Reference scoring does not match original activation")
    artifacts = reference.get("artifactHashes")
    require(legacy and artifacts is None or isinstance(artifacts, dict) and artifacts,
            "Original artifact hashes are required for new references")
    for name, digest in (artifacts or {}).items():
        require(isinstance(name, str) and name not in ("", ".", "..") and Path(name).name == name
                and "/" not in name and "\\" not in name and isinstance(digest, str)
                and re.fullmatch(r"[0-9a-f]{64}", digest), "Invalid original artifact identity")
    if not legacy:
        require({"config.json", "model.safetensors", "tokenizer.json", "tokenizer_config.json"}
                .issubset(artifacts), "Complete original model and tokenizer hashes are required")
    cases = reference.get("cases")
    require(isinstance(cases, list) and cases, "Reference cases are required")
    for case in cases:
        require(isinstance(case, dict) and isinstance(case.get("query"), str), "Invalid reference query")
        documents = case.get("documents")
        require(isinstance(documents, list) and 1 <= len(documents) <= 64
                and all(isinstance(document, str) for document in documents), "Invalid reference documents")
        status = case.get("expectedNativeStatus", 200)
        require(integer(status) and status in (200, 400), "Invalid expected native status")
        require(status == (200 if case["query"] and all(documents) else 400),
                "Empty original inputs must be explicit native refusal cases")
        logits = case.get("logits")
        require(isinstance(logits, list) and len(logits) == len(documents), "Incomplete original logits")
        expected_scores = [original.score(value, mode) for value in logits]
        scores = case.get("scores", expected_scores if legacy else None)
        require(isinstance(scores, list) and len(scores) == len(documents), "Incomplete original effective scores")
        require(all(isinstance(value, (int, float)) and not isinstance(value, bool)
                    and math.isfinite(value) and abs(value - expected) <= 1e-12
                    for value, expected in zip(scores, expected_scores)), "Original score activation changed")
        require(integer(case.get("promptTokens")) and 1 <= case["promptTokens"] <= 32768,
                "Invalid original complete-pair token usage")
        if not legacy:
            ids, segments, pairs = case.get("input_ids"), case.get("token_type_ids"), case.get("pairTokens")
            require(isinstance(ids, list) and isinstance(segments, list) and isinstance(pairs, list)
                    and len(ids) == len(segments) == len(pairs) == len(documents),
                    "Complete original per-document token IDs and segments are required")
            for token_ids, token_segments, pair in zip(ids, segments, pairs):
                require(isinstance(token_ids, list) and 3 <= len(token_ids) <= 512
                        and all(integer(value) and value >= 0 for value in token_ids), "Invalid original token IDs")
                require(isinstance(token_segments, list) and len(token_segments) == len(token_ids)
                        and all(integer(value) and value in (0, 1) for value in token_segments), "Invalid original segments")
                require(isinstance(pair, dict) and pair.get("input_ids") == token_ids
                        and pair.get("token_type_ids") == token_segments
                        and pair.get("attention_mask") == [1] * len(token_ids), "Original pair token receipt changed")
            require(sum(map(len, ids)) == case["promptTokens"], "Original pair token accounting changed")
    if not legacy:
        names = [case.get("name") for case in cases]
        require(all(isinstance(name, str) for name in names) and len(names) == len(set(names))
                and set(names) == {"relevant-and-irrelevant", "reordered-relevance", "stable-ties", "unicode",
                "empty-query", "empty-document", "maximum-documents", "complete-window"},
                "The complete deterministic original reference batch is required")
        maximum = next(case for case in cases if case["name"] == "maximum-documents")
        require(len(maximum["documents"]) == 64 and maximum.get("appCase") is False,
                "64-document case must retain its explicit native API scope")
        metadata = reference.get("reference")
        window = metadata.get("maximumTokens") if isinstance(metadata, dict) else None
        require(integer(window) and 4 <= window <= 512, "Original token window is required")
        complete = next(case for case in cases if case["name"] == "complete-window")
        require(len(complete["documents"]) == 1 and complete["promptTokens"] == window,
                "The complete original position window was not exercised")
    return {"rank": rank, "activation": mode, "scoring": original.SCORING[mode], "legacy": legacy}


def validate_response(value, case, mode, selector, top_n=None, return_documents=True):
    """Compare every returned score with its original index and task semantics."""
    require(isinstance(value, dict) and value.get("model") == selector and value.get("object") == "list",
            "Native model or list identity changed")
    require(value.get("scoring") == original.SCORING.get(mode), "Native original score activation changed")
    expected_scores = [original.score(logit, mode) for logit in case["logits"]]
    count = len(expected_scores) if top_n is None else min(top_n, len(expected_scores))
    entries = value.get("results")
    require(isinstance(entries, list) and len(entries) == count, "Native result count changed")
    expected_indices = sorted(range(len(expected_scores)), key=lambda index: (-expected_scores[index], index))[:count]
    indices, errors, scores = [], [], {}
    for item in entries:
        require(isinstance(item, dict), "Native result must be an object")
        index = item.get("index")
        require(integer(index) and 0 <= index < len(expected_scores) and index not in indices,
                "Native original document indices are invalid or duplicated")
        actual = item.get("relevance_score")
        require(isinstance(actual, (int, float)) and not isinstance(actual, bool) and math.isfinite(actual),
                "Native relevance score must be finite")
        require(mode == "identity" or 0 <= actual <= 1, "Native Sigmoid score is outside its range")
        errors.append(abs(actual - expected_scores[index]))
        require(errors[-1] <= original.TOLERANCE, "Native score exceeds original 0.001 tolerance")
        if return_documents:
            require(item.get("document") == {"text": case["documents"][index]}, "Native returned document changed")
        else:
            require("document" not in item, "Native returned an unrequested document")
        indices.append(index)
        scores[index] = actual
    require(indices == expected_indices, "Native score ordering or original stable ties changed")
    require(indices == sorted(indices, key=lambda index: (-scores[index], index)), "Native results are not score sorted")
    usage = value.get("usage")
    require(isinstance(usage, dict) and integer(usage.get("prompt_tokens")) and integer(usage.get("total_tokens"))
            and usage["prompt_tokens"] == usage["total_tokens"] == case["promptTokens"], "Native complete-pair usage changed")
    return {"indices": indices, "scores": [scores[index] for index in indices],
            "referenceScores": [expected_scores[index] for index in indices], "maximumAbsoluteError": max(errors)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--offline", action="store_true", help="Deny external networking to this gate/helper; retain loopback.")
    parser.add_argument("--offline-enforced", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Retain previous receipts; choose a fresh output directory")
    if args.offline:
        if sys.platform != "darwin":
            parser.error("The offline gate requires macOS sandbox-exec.")
        policy = '(version 1)(allow default)(deny network*)(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))'
        command = ["/usr/bin/sandbox-exec", "-p", policy, sys.executable, str(Path(__file__).resolve())]
        command += [argument for argument in sys.argv[1:] if argument != "--offline"] + ["--offline-enforced"]
        return subprocess.run(command, check=False).returncode
    reference = json.loads(args.reference.read_text())
    reviewed = validate_reference(reference)
    artifact_hashes = original.hashes(args.checkpoint)
    require(reference.get("artifactHashes") is None or artifact_hashes == reference["artifactHashes"],
            "Original checkpoint hashes differ from the CPU reference")
    args.output.mkdir(parents=True)
    transport = load_module("qwen_engine_transport", "verify-qwen-native-family-acceptance.py")
    args.fixtures_root, args.cache_home = args.output, args.output / "isolated-home"
    args.cache_home.mkdir()
    args.timeout, args.total_timeout = 120, 900
    report = {"startedUTC": datetime.datetime.now(datetime.timezone.utc).isoformat(), "rank": reviewed["rank"],
        "repository": reference["repository"], "revision": reference["revision"], "activation": reviewed["activation"],
        "scoring": reviewed["scoring"], "tolerance": original.TOLERANCE, "legacyReference": reviewed["legacy"],
        "referenceArtifactBinding": reference.get("artifactHashes") is not None,
        "binarySHA256": transport.sha256(args.binary), "referenceSHA256": transport.sha256(args.reference),
        "artifactHashes": artifact_hashes, "cases": [], "refusals": [], "failures": [],
        "scope": "Native helper API and original-checkpoint accuracy/lifecycle; app and accelerator evidence remain separate."}
    if args.offline_enforced:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.settimeout(2)
            result = probe.connect_ex(("1.1.1.1", 443))
        require(result in (errno.EPERM, errno.EACCES), "Offline sandbox did not deny external networking")
        report["offline"] = {"policy": "External networking denied for gate/helper descendants; loopback allowed.",
                             "negativeProbeErrno": result}
    engine = transport.Engine(args, report)
    selector = "bert-reranker:" + str(args.checkpoint.resolve())

    def memory_after():
        memory = engine.command("status")["memory"]
        require(integer(memory.get("reservedBytes")) and memory["reservedBytes"] == 0, "Native reservation remains")
        return memory

    def execute(case, label, top_n=None, return_documents=True, object_documents=False):
        body = {"model": selector, "query": case["query"], "documents": case["documents"], "return_documents": return_documents}
        if top_n is not None:
            body["top_n"] = top_n
        if object_documents:
            body["documents"] = [{"text": text} for text in case["documents"]]
        start = time.perf_counter()
        result = engine.http("/v1/rerank", body, expected=case.get("expectedNativeStatus", 200))
        elapsed = time.perf_counter() - start
        if case.get("expectedNativeStatus", 200) == 400:
            report["refusals"].append({"label": label, "response": result, "memoryAfter": memory_after()})
            return
        comparison = validate_response(result, case, reviewed["activation"], selector, top_n, return_documents)
        report["cases"].append({"label": label, "documentCount": len(case["documents"]), "top_n": top_n,
            "return_documents": return_documents, "objectDocuments": object_documents, **comparison,
            "endToEndSeconds": elapsed, "memoryAfter": memory_after(), "response": result})

    try:
        engine.start()
        for repeat in range(2):
            for index, case in enumerate(reference["cases"]):
                execute(case, f"repeat-{repeat}-{case.get('name', index)}")
        positive = [case for case in reference["cases"] if case.get("expectedNativeStatus", 200) == 200]
        case = positive[0]
        execute(case, "top-one-without-documents", top_n=1, return_documents=False)
        execute(case, "top-beyond-count-object-documents", top_n=len(case["documents"]) + 10, object_documents=True)
        execute(case, "all-without-documents", return_documents=False)
        base = {"model": selector, "query": "query", "documents": ["document"]}
        refusals = [
            ("no-documents", {"documents": []}), ("65-documents", {"documents": ["document"] * 65}),
            ("query-number", {"query": 42}), ("query-list", {"query": ["query"]}),
            ("empty-query", {"query": ""}), ("empty-document", {"documents": [""]}),
            ("document-number", {"documents": [42]}), ("document-list", {"documents": [["text"]]}),
            ("document-extra-field", {"documents": [{"text": "document", "extra": True}]}),
            ("document-wrong-text", {"documents": [{"text": 42}]}),
            ("top-zero", {"top_n": 0}), ("top-fraction", {"top_n": 1.5}), ("top-boolean", {"top_n": True}),
            ("return-documents-number", {"return_documents": 1}), ("unsupported-instruction", {"instruction": "rank"}),
            ("query-byte-limit", {"query": "x" * 65537}), ("document-byte-limit", {"documents": ["x" * 65537]}),
            ("total-byte-limit", {"documents": ["x" * 20000] * 64}),
            ("pair-token-window", {"documents": ["city " * 600]}),
        ]
        for label, patch in refusals:
            result = engine.http("/v1/rerank", {**base, **patch}, expected=400)
            report["refusals"].append({"label": label, "response": result, "memoryAfter": memory_after()})
        engine.command("unload")
        report["memoryAfterUnload"] = memory_after()
        execute(case, "complete-repeat-after-unload")
        full = next((item for item in positive if item.get("name") == "complete-window"), positive[-1])
        identity, stopped = str(uuid.uuid4()), {}
        body = {"model": selector, "query": full["query"], "documents": [full["documents"][0]] * 64}

        def pending():
            request = urllib.request.Request(engine.endpoint + "/v1/rerank", json.dumps(body, allow_nan=False).encode(),
                {"Authorization": "Bearer " + engine.token, "Content-Type": "application/json",
                 "x-mtplx-request-id": identity}, method="POST")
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
        deadline, acknowledgement = time.monotonic() + 5, None
        while thread.is_alive() and time.monotonic() < deadline:
            acknowledgement = engine.http("/v1/mtplx/cancel/" + identity, {})
            if acknowledgement.get("cancelled"):
                break
            time.sleep(0.005)
        thread.join(timeout=args.timeout)
        report["cancellation"] = {"requestId": identity, "documentCount": 64,
            "acknowledgement": acknowledgement, **stopped, "threadFinished": not thread.is_alive()}
        require(not thread.is_alive() and acknowledgement and acknowledgement.get("cancelled") is True
                and stopped.get("status") == 499, "Cancellation requires registered acknowledgement plus HTTP 499")
        report["cancellation"]["memoryAfter"] = memory_after()
        execute(case, "complete-repeat-after-cancellation")
        require(original.hashes(args.checkpoint) == artifact_hashes, "Original checkpoint changed during native execution")
        report["artifactHashesAfter"] = artifact_hashes
    except Exception as error:
        report["failures"].append({"type": type(error).__name__, "message": str(error).replace(engine.token, "[redacted]")})
    finally:
        engine.close()
        report["exchanges"] = engine.exchanges
        (args.output / "receipt.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print(json.dumps({"rank": reviewed["rank"], "cases": len(report["cases"]), "refusals": len(report["refusals"]),
                      "failures": report["failures"], "engineExitCode": report["engineExitCode"]}))
    return 1 if report["failures"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
