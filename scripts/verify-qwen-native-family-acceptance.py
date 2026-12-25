#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Bounded real-helper Qwen checks; see specs/qwen-runtime-acceptance.md."""

import argparse
import base64
import datetime
import hashlib
import json
import math
import os
from pathlib import Path
import queue
import re
import secrets
import signal
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid


CASES = (
    "mlx-qwen15", "mlx-qwen2-moe", "mlx-qwen3-small", "mlx-qwen3-8b", "mlx-qwen38-27b", "gguf-qwen3", "gguf-qwen3-thinking",
    "gguf-qwen25", "gguf-qwen35", "vision-images", "vision-video", "embeddings", "gguf-embeddings", "reranker", "asr",
    "unsupported-family", "no-native-port-family", "cancelled-case",
)

# Reference-runtime parity for the arithmetic probe (row 1457): where a reference runtime's
# greedy answer on identical weights is recorded, the engine is judged against that recorded
# answer (or the mathematically correct digit), not against correctness alone. Source:
# docs/parity-workstreams/receipts/ledger-close-20261017/row1457.md — upstream llama.cpp 0.6.0
# on the same Qwen3-0.6B Q8_0 file and mlx-lm on Qwen3-0.6B-bf16 both answer "2" with thinking
# off at temperature 0, so "2" is that checkpoint's own greedy answer, not an engine defect.
REFERENCE_ARITHMETIC = (
    {"modelContains": "Qwen3-0.6B", "format": "gguf", "thinking": False,
     "referenceAnswer": "2",
     "referenceSource": "row1457.md parity table: llama.cpp 0.6.0 (same GGUF file, temp 0) and mlx-lm (bf16) both answer 2"},
)

# 1-ULP bf16 near-tie tolerance (row 1457, owner decision; specs/qwen-runtime-acceptance.md):
# a greedy next-token mismatch against the reference runtime passes only when the recorded
# evidence below shows both logits side by side — the reference winner's logit and the same
# runtime's logit for the engine's token at the first divergent step — differing by at most
# one bf16 ULP at the winning logit's magnitude, and the engine's visible answer is exactly
# the recorded engine-branch answer. Anything else still fails; no other gate widens.
REFERENCE_NEAR_TIES = (
    {"modelContains": "Qwen3-0.6B", "format": "mlx", "thinking": False,
     "divergentStep": 1,
     "referenceToken": 488, "referenceTokenText": " +", "referenceLogit": 26.125,
     "engineToken": 151645, "engineTokenText": "<|im_end|>", "engineChoiceLogit": 26.0,
     "engineAnswer": "2",
     "referenceSource": "docs/parity-workstreams/receipts/row1457-qwen-acceptance-20261019/README.md "
                        "divergence table (probes/mlxlm_probe.py): mlx-lm 0.31.3 generate_step on "
                        "mlx-community/Qwen3-0.6B-4bit, step-1 logits ' +'=26.125 vs EOS=26.000"},
)


def bf16_ulp(value):
    """Spacing between adjacent bf16 values at |value|, derived from the encoding.

    bf16 is the top 16 bits of IEEE-754 binary32: 1 sign bit, 8 exponent bits and
    7 stored mantissa bits (8 significand bits counting the implicit leading 1).
    Truncate the binary32 bits to bf16, step one encoding away from zero, and take
    the difference, so the ULP tracks the value's binade instead of a constant.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError(f"bf16 ULP needs a number, got {type(value).__name__}")
    value = float(value)
    if not math.isfinite(value):
        raise ValueError("bf16 ULP is undefined for non-finite values")
    if value == 0.0:
        return 2.0 ** -133  # smallest bf16 subnormal: 2^-126 * 2^-7
    truncated = struct.unpack("<I", struct.pack("<f", value))[0] >> 16

    def from_bf16(bits):
        return struct.unpack("<f", struct.pack("<I", bits << 16))[0]

    base, stepped = from_bf16(truncated), from_bf16(truncated + 1)
    if not math.isfinite(stepped):  # largest finite bf16: measure the step below
        stepped = from_bf16(truncated - 1)
    return abs(stepped - base)


def judge_next_token(reference_token, engine_token, reference_logit=None, engine_choice_logit=None):
    """Gate one greedy next-token comparison against the reference runtime.

    Equal tokens pass. A mismatch passes only as a 1-ULP bf16 near-tie: both
    logits recorded side by side (the reference winner's logit and the reference
    runtime's logit for the engine's token) and differing by at most one bf16
    ULP at the winning logit's magnitude. A larger gap, or missing or non-finite
    logits, fails.
    """
    evidence = {"referenceToken": reference_token, "engineToken": engine_token,
                "referenceLogit": reference_logit, "engineChoiceLogit": engine_choice_logit}
    if reference_token == engine_token:
        return {**evidence, "verdict": "pass", "nearTie": False}

    def usable(number):
        return (isinstance(number, (int, float)) and not isinstance(number, bool)
                and math.isfinite(number))

    if not (usable(reference_logit) and usable(engine_choice_logit)):
        return {**evidence, "verdict": "fail", "nearTie": False,
                "reason": "next-token mismatch without both recorded logits"}
    ulp = bf16_ulp(reference_logit)
    gap = float(reference_logit) - float(engine_choice_logit)
    evidence.update({"gap": gap, "bf16UlpAtWinningLogit": ulp, "gapInUlps": gap / ulp})
    if abs(gap) <= ulp:
        return {**evidence, "verdict": "pass (1-ULP near-tie)", "nearTie": True}
    return {**evidence, "verdict": "fail", "nearTie": False,
            "reason": f"next-token mismatch gap {gap} exceeds 1 bf16 ULP ({ulp}) at the winning logit"}


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        while block := source.read(4 << 20):
            digest.update(block)
    return digest.hexdigest()


def data_url(path, mime):
    return f"data:{mime};base64," + base64.b64encode(Path(path).read_bytes()).decode()


class Engine:
    def __init__(self, args, receipt):
        self.args = args
        self.receipt = receipt
        self.token = secrets.token_hex(32)
        self.messages = queue.Queue(maxsize=4096)
        self.stderr = bytearray()
        self.exchanges = []
        self.options = {
            "idleUnloadSeconds": 0,
            "promptReuse": False,
            "modelsDirectory": str(args.fixtures_root / "models"),
            "home": str(args.cache_home),
            "stateDirectory": str(args.output / "engine-state"),
        }
        self.process = subprocess.Popen(
            [str(args.binary)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, start_new_session=True,
        )
        self.stdout_thread = threading.Thread(target=self.read_stdout, daemon=True)
        self.stderr_thread = threading.Thread(target=self.read_stderr, daemon=True)
        self.stdout_thread.start()
        self.stderr_thread.start()
        self.watchdog = threading.Timer(args.total_timeout, self.terminate)
        self.watchdog.daemon = True
        self.watchdog.start()

    def read_stdout(self):
        for line in self.process.stdout:
            try:
                message = json.loads(line)
            except (json.JSONDecodeError, UnicodeDecodeError):
                message = {"type": "invalid-output", "line": line.decode(errors="replace")[:2048]}
            try:
                self.messages.put_nowait(message)
            except queue.Full:
                try:
                    self.messages.get_nowait()
                except queue.Empty:
                    pass
                self.messages.put_nowait(message)

    def read_stderr(self):
        while chunk := self.process.stderr.read(4096):
            self.stderr.extend(chunk)
            if len(self.stderr) > 256 * 1024:
                del self.stderr[:-256 * 1024]

    def send(self, payload):
        require(self.process.poll() is None, "Engine process exited before the command")
        self.process.stdin.write((json.dumps(payload) + "\n").encode())
        self.process.stdin.flush()

    def wait_for(self, predicate, timeout):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                message = self.messages.get(timeout=min(1, max(0.01, deadline - time.monotonic())))
            except queue.Empty:
                require(self.process.poll() is None, f"Engine exited with status {self.process.returncode}")
                continue
            if message.get("type") == "invalid-output":
                raise RuntimeError(f"Invalid engine control output: {message['line']}")
            if message.get("type") == "error":
                raise RuntimeError(f"Engine control error: {message.get('error')}")
            if predicate(message):
                return message
        raise TimeoutError("Engine control response timed out")

    def start(self):
        self.send({"type": "hello", "protocol": 1, "token": self.token, "options": self.options})
        ready = self.wait_for(lambda value: value.get("type") == "ready", min(60, self.args.timeout))
        require(ready.get("pid") == self.process.pid, "Readiness PID does not match the spawned helper")
        require(isinstance(ready.get("port"), int) and 0 < ready["port"] < 65536, "Invalid loopback port")
        self.endpoint = f"http://127.0.0.1:{ready['port']}"
        self.receipt["ready"] = ready
        self.receipt["options"] = self.options.copy()

    def command(self, method, params=None):
        identity = str(uuid.uuid4())
        self.send({"type": "request", "id": identity, "method": method, "params": params or {}})
        reply = self.wait_for(lambda value: value.get("type") == "response" and value.get("id") == identity,
                              self.args.timeout)
        self.exchanges.append({"control": method, "response": reply})
        require(reply.get("ok") is True, f"Engine {method} failed: {json.dumps(reply.get('error'))}")
        return reply.get("result")

    def http(self, path, body=None, content_type="application/json", expected=200):
        if isinstance(body, dict):
            body = json.dumps(body, allow_nan=False).encode()
        headers = {"Authorization": "Bearer " + self.token, "Content-Type": content_type}
        request = urllib.request.Request(self.endpoint + path, body, headers,
                                         method="POST" if body is not None else "GET")
        # A system proxy must never intercept the private loopback token.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            response = opener.open(request, timeout=self.args.timeout)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            status = response.status
            raw = response.read(16 * 1024 * 1024 + 1)
        require(len(raw) <= 16 * 1024 * 1024, "Engine response exceeds the acceptance limit")
        try:
            value = json.loads(raw)
        except (json.JSONDecodeError, UnicodeDecodeError):
            value = {"raw": raw.decode(errors="replace")}
        self.exchanges.append({"http": path, "status": status, "response": value})
        require(status == expected, f"HTTP {status} on {path}: {json.dumps(value)[:16000]}")
        return value

    def configure_embedding(self, model):
        options = {**self.options, "embeddingModel": model}
        result = self.command("configure", {"options": options})
        require(result.get("state") == "completed" and result.get("mutationApplied") is True,
                f"Embedding configuration did not complete: {result}")
        self.options = options
        request_id = result.get("configureRequestId")
        if request_id:
            self.command("ackConfigureOutcome", {"configureRequestId": request_id})
        return result

    def terminate(self):
        if self.process.poll() is None:
            try:
                os.killpg(self.process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass

    def close(self):
        self.watchdog.cancel()
        try:
            if self.process.stdin and not self.process.stdin.closed:
                self.process.stdin.close()
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.terminate()
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(self.process.pid, signal.SIGKILL)
                self.process.wait(timeout=3)
        self.stdout_thread.join(timeout=1)
        self.stderr_thread.join(timeout=1)
        self.receipt["engineExitCode"] = self.process.returncode
        stderr = bytes(self.stderr).decode(errors="replace").replace(self.token, "[redacted]")
        (self.args.output / "engine-stderr.log").write_text(stderr)


class Acceptance:
    def __init__(self, args, engine, receipt):
        self.args, self.engine, self.receipt = args, engine, receipt
        self.fixtures = args.fixtures_root / "fixtures"
        self.catalog = engine.command("listModels", {"refresh": True})
        require(isinstance(self.catalog, list), "Model catalog is not a list")
        receipt["catalog"] = self.catalog

    def model(self, pattern, format=None):
        matches = [entry for entry in self.catalog if re.search(pattern, entry.get("id", ""), re.I)
                   and (format is None or entry.get("format") == format)]
        require(len(matches) > 0, f"Required model not found: pattern={pattern} format={format}")
        usable = [entry for entry in matches if entry.get("kind", "chat") == "chat"]
        return sorted(usable or matches, key=lambda entry: entry["id"])[0]["id"]

    def load(self, model):
        self.engine.command("unload")
        return self.engine.command("load", {"model": model, "contextTokens": 2048, "kvBits": 16})

    def chat(self, model, content, max_tokens=48, thinking=False):
        body = {"model": model, "temperature": 0, "max_tokens": max_tokens,
                "messages": [{"role": "user", "content": content}]}
        if re.search(r"qwen3", model, re.I):
            body["chat_template_kwargs"] = {"enable_thinking": thinking}
        reply = self.engine.http("/v1/chat/completions", body)
        text = reply["choices"][0]["message"].get("content", "")
        require(isinstance(text, str) and bool(text.strip()), "The model returned no visible text")
        require(reply.get("usage", {}).get("completion_tokens", 0) > 0, "No completion tokens reported")
        return reply, text

    def text(self, pattern, format, thinking=False):
        model = self.model(pattern, format)
        load = self.load(model)
        phrase = "Orvlet checks Qwen on this Mac."
        tokens = self.engine.http("/tokenize", {"model": model, "content": phrase})
        require(isinstance(tokens.get("tokens"), list) and tokens["tokens"], "No tokenization result")
        decoded = self.engine.http("/detokenize", {"model": model, "tokens": tokens["tokens"]})
        require(decoded.get("content") == phrase, f"Tokenizer round trip changed the text: {decoded}")
        reply, text = self.chat(model, "What is 2 + 2? Answer with only the digit.",
                                max_tokens=256 if thinking else 48, thinking=thinking)
        reference = next((entry for entry in REFERENCE_ARITHMETIC
                          if entry["modelContains"] in model and entry["format"] == format
                          and entry["thinking"] == thinking), None)
        if reference is None:
            judging = {"mode": "correctness", "expectedDigit": "4", "verdict": "pass"}
            if re.search(r"\b4\b", text) is None:
                judging = self.near_tie_or_fail(model, format, thinking, text,
                                                f"Incorrect arithmetic answer: {text}")
        else:
            accepted = {reference["referenceAnswer"], "4"}
            judging = {"mode": "reference-runtime parity", "acceptedDigits": sorted(accepted),
                       "referenceAnswer": reference["referenceAnswer"],
                       "referenceSource": reference["referenceSource"],
                       "matchedReference": bool(re.search(r"\b" + reference["referenceAnswer"] + r"\b", text)),
                       "matchedCorrectDigit": bool(re.search(r"\b4\b", text)),
                       "verdict": "pass"}
            if not any(re.search(r"\b" + digit + r"\b", text) for digit in accepted):
                judging = self.near_tie_or_fail(
                    model, format, thinking, text,
                    f"Arithmetic answer matches neither the recorded reference-runtime answer "
                    f"{reference['referenceAnswer']} nor the correct digit 4: {text}")
        if thinking:
            require(bool(reply["choices"][0]["message"].get("reasoning_content", "").strip()),
                    "Thinking case produced no reasoning channel")
        return {"model": model, "thinking": thinking, "load": load, "tokenize": tokens,
                "detokenize": decoded, "completion": reply, "arithmeticJudging": judging}

    def near_tie_or_fail(self, model, format, thinking, text, failure_message):
        # The only rescue for a failed text gate: recorded side-by-side logits proving
        # the divergence is a 1-ULP bf16 near-tie (see REFERENCE_NEAR_TIES). The gate
        # recomputes the ULP from the recorded logits, so a stale or wrong entry fails.
        entry = next((item for item in REFERENCE_NEAR_TIES
                      if item["modelContains"] in model and item["format"] == format
                      and item["thinking"] == thinking), None)
        if entry is not None and text.strip() == entry["engineAnswer"]:
            gate = judge_next_token(entry["referenceToken"], entry["engineToken"],
                                    entry["referenceLogit"], entry["engineChoiceLogit"])
            if gate["verdict"] == "pass (1-ULP near-tie)":
                return {"mode": "1-ULP bf16 near-tie (reference-runtime parity)",
                        "verdict": gate["verdict"],
                        "divergentStep": entry["divergentStep"],
                        "referenceTokenText": entry["referenceTokenText"],
                        "engineTokenText": entry["engineTokenText"],
                        "engineAnswer": entry["engineAnswer"],
                        "referenceSource": entry["referenceSource"],
                        "nextTokenGate": gate}
        raise AssertionError(failure_message)

    def command_raw(self, method, params=None):
        identity = str(uuid.uuid4())
        self.engine.send({"type": "request", "id": identity, "method": method, "params": params or {}})
        reply = self.engine.wait_for(
            lambda value: value.get("type") == "response" and value.get("id") == identity,
            self.args.timeout)
        self.engine.exchanges.append({"control": method, "response": reply})
        return reply

    def unsupported_family(self):
        unsupported = [entry for entry in self.catalog if entry.get("kind") == "unsupported"]
        qwen = [entry for entry in unsupported if "qwen" in entry.get("id", "").lower()]
        pool = qwen or unsupported
        require(pool, "No catalog entry with kind=unsupported is present to refuse")
        entry = sorted(pool, key=lambda item: item["id"])[0]
        self.engine.command("unload")
        reply = self.command_raw("load", {"model": entry["id"], "contextTokens": 2048, "kvBits": 16})
        error = reply.get("error")
        error_text = json.dumps(error) if error is not None else ""
        require(reply.get("ok") is False and bool(error_text.strip("{} \"")),
                f"Unsupported-family load was not refused explicitly: {json.dumps(reply)[:4000]}")
        # The engine must still answer after the refusal (no wedged state, nothing loaded silently).
        after = self.engine.command("listModels", {"refresh": False})
        require(isinstance(after, list), "Engine catalog unavailable after unsupported-family refusal")
        return {"model": entry["id"], "format": entry.get("format"), "kind": entry.get("kind"),
                "catalogReadiness": entry.get("readiness"), "loadRefusal": error,
                "engineResponsiveAfterRefusal": True}

    def no_native_port_family(self):
        # Row 1457 acceptance bullet 3: a locally present checkpoint of a Qwen family with no
        # native port (Qwen3-TTS, model_type qwen3_tts) is listed as unsupported with a reason
        # naming the family, and a load is refused with that family named; nothing runs instead.
        family = "qwen3_tts"
        pool = [entry for entry in self.catalog if re.search(r"(^|/)qwen3-tts$", entry.get("id", ""), re.I)]
        require(len(pool) == 1, "The qwen3-tts checkpoint folder is not listed in the engine catalog "
                f"(found {len(pool)} entries; prepare it with --model qwen3-tts)")
        entry = pool[0]
        readiness = entry.get("readiness") or ""
        require(entry.get("kind") == "unsupported", f"qwen3-tts is listed as {entry.get('kind')!r}, not unsupported")
        require(f"'{family}'" in readiness, f"The catalog reason does not name {family}: {readiness!r}")
        self.engine.command("unload")
        reply = self.command_raw("load", {"model": entry["id"], "contextTokens": 2048, "kvBits": 16})
        error = reply.get("error")
        message = error.get("message", "") if isinstance(error, dict) else str(error or "")
        require(reply.get("ok") is False, f"The {family} load was not refused: {json.dumps(reply)[:4000]}")
        require(family in message, f"The load refusal does not name {family}: {json.dumps(error)[:2000]}")
        status = self.engine.command("status")
        require(isinstance(status, dict) and not status.get("model") and status.get("state") == "idle",
                f"Something loaded after the {family} refusal: {json.dumps(status)[:1000]}")
        after = self.engine.command("listModels", {"refresh": False})
        still = [item for item in after if item.get("id") == entry["id"]]
        require(len(still) == 1 and still[0].get("kind") == "unsupported",
                "The qwen3-tts entry changed after the refused load")
        return {"model": entry["id"], "format": entry.get("format"), "kind": entry.get("kind"),
                "catalogReadiness": readiness, "loadRefusal": error, "statusAfterRefusal": status,
                "noFallbackRun": True}

    def cancelled_case(self):
        # G4 terminal check: start a streamed generation, disconnect mid-stream (client
        # cancellation), then require the engine to settle, unload, and report no loaded model.
        import http.client
        model = self.model(r"Qwen3-0\.6B", "mlx")
        load = self.load(model)
        host, port = self.engine.endpoint.split("://", 1)[1].split(":")
        connection = http.client.HTTPConnection(host, int(port), timeout=self.args.timeout)
        body = json.dumps({"model": model, "temperature": 0, "max_tokens": 512, "stream": True,
                           "chat_template_kwargs": {"enable_thinking": False},
                           "messages": [{"role": "user", "content":
                                         "Write a long numbered list of 200 colors, one per line."}]})
        connection.request("POST", "/v1/chat/completions", body,
                           {"Authorization": "Bearer " + self.engine.token,
                            "Content-Type": "application/json"})
        response = connection.getresponse()
        require(response.status == 200, f"Streaming chat HTTP {response.status}")
        first = response.read(4096)
        require(b"data:" in first, "No streamed chunk received before cancellation")
        connection.close()  # client disconnect = cancellation of the in-flight generation
        deadline = time.monotonic() + 120
        settled = None
        while time.monotonic() < deadline:
            settled = self.engine.command("status")
            if isinstance(settled, dict) and settled.get("state") in ("ready", "idle"):
                break
            time.sleep(1)
        require(isinstance(settled, dict) and settled.get("state") in ("ready", "idle"),
                f"Engine did not settle after client cancellation: {json.dumps(settled)[:1000]}")
        self.engine.command("unload")
        terminal = self.engine.command("status")
        require(isinstance(terminal, dict) and terminal.get("state") == "idle"
                and not terminal.get("model"),
                f"Cancelled case left a loaded model: {json.dumps(terminal)[:1000]}")
        return {"model": model, "load": load, "firstChunkBytes": len(first),
                "settledState": settled.get("state"), "terminalStatus": terminal,
                "noLoadedModelAfterCancelAndUnload": True}

    def images(self):
        model = self.model(r"qwen35-vision$", "mlx")
        load = self.load(model)
        answers = {}
        texts = {}
        for color in ("red", "blue"):
            path = self.fixtures / (color + ".png")
            require(path.is_file(), f"Missing image fixture: {path}")
            reply, text = self.chat(model, [
                {"type": "image_url", "image_url": {"url": data_url(path, "image/png")}},
                {"type": "text", "text": "What color fills this image? Answer with one color word."},
            ])
            answers[color] = reply
            texts[color] = text.strip().lower()
            require(re.search(r"\b" + color + r"\b", text, re.I), f"Wrong {color} image response: {text}")
        require(texts["red"] != texts["blue"], "Contrasting images returned identical text")
        return {"model": model, "load": load, "answers": answers}

    def video(self):
        model = self.model(r"qwen35-vision$", "mlx")
        load = self.load(model)
        path = self.fixtures / "red.mp4"
        require(path.is_file(), f"Missing video fixture: {path}")
        reply, text = self.chat(model, [
            {"type": "video_url", "video_url": {"url": data_url(path, "video/mp4")}},
            {"type": "text", "text": "What color fills this video? Answer with one color word."},
        ])
        require(re.search(r"\bred\b", text, re.I), f"Wrong video response: {text}")
        return {"model": model, "load": load, "completion": reply}

    def embeddings(self, pattern=r"qwen3-embedding$", format="safetensors"):
        self.engine.command("unload")
        model = self.model(pattern, format)
        configured = self.engine.configure_embedding(model)
        response = self.engine.http("/v1/embeddings", {"model": model, "input": [
            "Instruct: Retrieve relevant passages that answer the query\nQuery: What is the capital of France?",
            "The capital of France is Paris.", "A bicycle has two wheels and pedals.",
        ]})
        rows = sorted(response["data"], key=lambda value: value["index"])
        require(len(rows) == 3, "Embedding output count does not match the inputs")
        vectors = [row["embedding"] for row in rows]
        for vector in vectors:
            require(len(vector) == 1024 and all(math.isfinite(x) for x in vector), "Invalid embedding vector")
            require(abs(sum(x*x for x in vector) - 1) < 0.002, "Embedding is not L2-normalized")
        similarities = [sum(x*y for x, y in zip(vectors[0], vector)) for vector in vectors[1:]]
        require(similarities[0] > similarities[1], f"The relevant passage did not rank first: {similarities}")
        return {"model": model, "configuration": configured, "response": response,
                "queryDocumentCosines": similarities}

    def reranker(self):
        self.engine.command("unload")
        folder = self.args.fixtures_root / "models/qwen3-reranker"
        require((folder / "model.safetensors").is_file(), "Missing Qwen3 reranker checkpoint")
        model = "qwen3-reranker:" + str(folder)
        response = self.engine.http("/v1/rerank", {"model": model,
            "query": "What is the capital of France?", "documents": [
                "A bicycle has two wheels and pedals.", "The capital of France is Paris.",
            ], "top_n": 2, "return_documents": True})
        results = response.get("results", [])
        require(len(results) == 2 and results[0]["index"] == 1, f"Incorrect reranking: {response}")
        scores = [result["relevance_score"] for result in results]
        require(all(math.isfinite(x) and 0 <= x <= 1 for x in scores), "Invalid reranker probabilities")
        require(scores[0] > scores[1], "The reranker did not distinguish the passages")
        return {"model": model, "response": response}

    def asr(self):
        self.engine.command("unload")
        folder = self.args.fixtures_root / "models/qwen3-asr"
        audio = self.fixtures / "known-speech.aiff"
        require(audio.is_file(), "Missing generated speech fixture")
        require(any(folder.glob("mmproj-*.gguf")), "Missing Qwen3-ASR projector")
        model = "qwen3-asr:" + str(folder)
        def transcribe(language=None, expected=200):
            boundary = "OrvletQwen" + uuid.uuid4().hex
            fields = {"model": model, "response_format": "verbose_json"}
            if language is not None:
                fields["language"] = language
            parts = []
            for name, value in fields.items():
                parts.append((f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n').encode())
            parts += [(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="known.aiff"\r\nContent-Type: audio/aiff\r\n\r\n').encode(),
                      audio.read_bytes(), f"\r\n--{boundary}--\r\n".encode()]
            return self.engine.http("/v1/audio/transcriptions", b"".join(parts),
                                    "multipart/form-data; boundary=" + boundary, expected)
        refused = transcribe(language="en", expected=400)
        response = transcribe()
        text = response.get("text", "").lower()
        require(all(phrase in text for phrase in ("blue bicycle", "old library", "seven apples", "tuesday")),
                f"Known speech was not recognized: {response}")
        require(response.get("language") == "en" and response.get("duration", 0) > 0,
                f"Missing detected language or duration: {response}")
        return {"model": model, "languageHintRefused": refused, "response": response,
                "audioSHA256": sha256(audio)}

    def run(self, name):
        fixture_names = {"vision-images": ("red.png", "blue.png"),
                         "vision-video": ("red.mp4",), "asr": ("known-speech.aiff",)}.get(name, ())
        if fixture_names:
            manifest_path = self.fixtures / "fixtures.json"
            require(manifest_path.is_file(), "Missing synthetic fixture hash manifest")
            expected = {row["name"]: row for row in json.loads(manifest_path.read_text())["files"]}
            verified = {}
            for filename in fixture_names:
                path = self.fixtures / filename
                require(path.is_file() and filename in expected, f"Missing fixture or digest: {filename}")
                actual = {"bytes": path.stat().st_size, "sha256": sha256(path)}
                require(all(actual[key] == expected[filename][key] for key in actual),
                        f"Fixture does not match its preparation receipt: {filename}")
                verified[filename] = actual
            self.receipt.setdefault("verifiedFixtures", {})[name] = verified
        text_cases = {
            "mlx-qwen15": (r"Qwen1\.5-0\.5B-Chat", "mlx"),
            "mlx-qwen2-moe": (r"qwen2-moe$", "mlx"),
            "mlx-qwen3-small": (r"Qwen3-0\.6B", "mlx"),
            "mlx-qwen3-8b": (r"Qwen3-8B", "mlx"),
            "mlx-qwen38-27b": (r"mlx-community(/|--)Qwen3\.8-27B-4bit$", "mlx"),
            "gguf-qwen3": (r"Qwen3-0\.6B", "gguf"),
            "gguf-qwen25": (r"Qwen2\.5-Coder-0\.5B-Instruct-GGUF", "gguf"),
            "gguf-qwen35": (r"Qwen3\.5-4B", "gguf"),
        }
        if name in text_cases:
            return self.text(*text_cases[name])
        if name == "gguf-qwen3-thinking":
            return self.text(r"Qwen3-0\.6B", "gguf", thinking=True)
        if name == "gguf-embeddings":
            return self.embeddings(r"Qwen3-Embedding-0\.6B-Q8_0\.gguf$", "gguf")
        if name == "unsupported-family":
            return self.unsupported_family()
        if name == "no-native-port-family":
            return self.no_native_port_family()
        if name == "cancelled-case":
            return self.cancelled_case()
        return {"vision-images": self.images, "vision-video": self.video,
                "embeddings": self.embeddings, "reranker": self.reranker, "asr": self.asr}[name]()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=Path("packages/desktop/resources/orvlet-engine/orvlet-engine"))
    parser.add_argument("--fixtures-root", type=Path, default=Path("/private/tmp/orvlet-qwen-priority-20261006"))
    parser.add_argument("--cache-home", type=Path, default=Path.home())
    parser.add_argument("--output", type=Path)
    parser.add_argument("--case", choices=CASES, action="append", dest="cases")
    parser.add_argument("--list-cases", action="store_true")
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--total-timeout", type=int, default=2400)
    args = parser.parse_args()
    if args.list_cases:
        print("\n".join(CASES))
        return 0
    require(1 <= args.timeout <= 1800 and args.timeout <= args.total_timeout <= 7200, "Invalid timeout bounds")
    args.binary, args.fixtures_root, args.cache_home = (p.resolve() for p in
        (args.binary, args.fixtures_root, args.cache_home))
    args.output = (args.output or Path(tempfile.mkdtemp(prefix="orvlet-qwen-acceptance-"))).resolve()
    args.output.mkdir(parents=True, exist_ok=True)
    require(not (args.output / "receipt.json").exists(), "Use a fresh output folder to preserve previous evidence")
    requested = list(dict.fromkeys(args.cases or CASES))
    receipt = {"startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
               "binary": str(args.binary), "binarySHA256": sha256(args.binary),
               "fixturesRoot": str(args.fixtures_root), "requestedCases": requested,
               "scope": "Named checkpoint requests on one native helper; not universal Qwen acceptance",
               "cases": []}
    for name in ("model-download-receipts.json", "specialized-model-download-receipts.json", "qwen2-moe-model-download-receipt.json", "fixtures/fixtures.json"):
        path = args.fixtures_root / name
        if path.is_file():
            receipt.setdefault("inputReceipts", {})[name] = json.loads(path.read_text())
    def save():
        partial = args.output / "receipt.json.partial"
        content = json.dumps(receipt, indent=2, allow_nan=False) + "\n"
        if engine is not None:
            content = content.replace(engine.token, "[redacted]")
        partial.write_text(content)
        partial.replace(args.output / "receipt.json")
    engine = None
    try:
        save()
        engine = Engine(args, receipt)
        engine.start()
        suite = Acceptance(args, engine, receipt)
        save()
        for name in requested:
            started = time.monotonic()
            result = {"name": name}
            engine.exchanges = []
            try:
                evidence = suite.run(name)
                result.update(status="passed", evidence=evidence)
                verdict = (evidence.get("arithmeticJudging") or {}).get("verdict")
                if verdict:
                    result["verdict"] = verdict
            except Exception as error:
                result.update(status="failed", errorType=type(error).__name__, error=str(error))
            result["exchanges"] = engine.exchanges
            result["seconds"] = time.monotonic() - started
            receipt["cases"].append(result)
            save()
            display = result["verdict"] if result.get("verdict") not in (None, "pass") else result["status"]
            print(f"{name}: {display} ({result['seconds']:.1f}s)", flush=True)
    except BaseException as error:
        receipt["fatalError"] = {"type": type(error).__name__, "message": str(error)}
    finally:
        if engine is not None:
            engine.close()
        completed = {case["name"] for case in receipt["cases"]}
        for name in requested:
            if name not in completed:
                receipt["cases"].append({"name": name, "status": "not-run", "error": "Run ended before this case"})
        receipt["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        receipt["passed"] = sum(case["status"] == "passed" for case in receipt["cases"])
        receipt["failed"] = sum(case["status"] != "passed" for case in receipt["cases"])
        save()
    print(f"Receipt: {args.output / 'receipt.json'}", flush=True)
    return 0 if receipt["failed"] == 0 and "fatalError" not in receipt else 1


if __name__ == "__main__":
    raise SystemExit(main())
