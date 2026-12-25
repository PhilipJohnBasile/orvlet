# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""External teacher routes for on-policy distillation (row 1554, specs/teacher-distillation-v153.md,
"External teacher routes").

The teacher is a server the user configured that speaks the OpenAI ``/v1/completions`` contract with
token-id prompts and id-bearing ``top_logprobs`` (for example ``llama-server``), reached either
directly over HTTP (loopback or https) or through a stdio relay started over SSH on the user's runner
(``orvlet_teacher_relay.py``). For every scored position the client sends the exact student prefix as
token ids and receives the teacher's top-k next-token log-probabilities.

What makes a response admissible (checked here, counted by ``TeacherScoreQueue``):

- revision-bound: every answer must report the declared ``model`` name and the ``system_fingerprint``
  pinned by the probe; anything else is ``stale``;
- sequence-bound: every answer's ``usage.prompt_tokens`` must equal the prefix length that was sent;
  otherwise the sequence digest is not confirmed (``mismatched``);
- vocabulary-bound: every returned token id must carry the same bytes as the student's token with
  that id; a different tokenizer is refused at the probe and any later disagreement is ``mismatched``.

Standard library only (plus numpy where dense arrays are built by the caller).
"""

import hashlib
import json
import subprocess
import threading
import time
import urllib.error
import urllib.request

MAX_TOP_K = 20


class EndpointError(Exception):
    pass


class HttpTransport:
    """POSTs JSON to ``baseURL`` + path. No redirects are followed; nothing is retried."""

    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    def __init__(self, base_url):
        self.base_url = base_url.rstrip("/")
        self.opener = urllib.request.build_opener(self._NoRedirect, urllib.request.ProxyHandler({}))

    def request(self, path, body, timeout):
        data = None if body is None else json.dumps(body).encode("utf-8")
        http = urllib.request.Request(self.base_url + path, data=data, method="GET" if data is None else "POST", headers={"content-type": "application/json"})
        try:
            with self.opener.open(http, timeout=timeout) as response:
                return response.status, json.loads(response.read(16 * 1024 * 1024).decode("utf-8"))
        except urllib.error.HTTPError as error:
            try:
                return error.code, json.loads(error.read(65536).decode("utf-8"))
            except ValueError:
                return error.code, None
        except Exception as error:
            raise EndpointError(str(error)[:300])

    def close(self):
        pass


class RelayTransport:
    """JSON lines over the stdio of one relay process (``ssh … python orvlet_teacher_relay.py``)."""

    def __init__(self, argv, env=None):
        self.process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        self.lock = threading.Lock()
        self.pending = {}
        self.counter = 0
        self.closed = False
        threading.Thread(target=self._read, daemon=True).start()
        self.stderr_tail = []
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read(self):
        for raw in self.process.stdout:
            try:
                answer = json.loads(raw.decode("utf-8"))
            except ValueError:
                continue
            slot = self.pending.pop(answer.get("id"), None)
            if slot is not None:
                slot["answer"] = answer
                slot["event"].set()
        self.closed = True
        for slot in list(self.pending.values()):
            slot["event"].set()

    def _read_stderr(self):
        for raw in self.process.stderr:
            self.stderr_tail = (self.stderr_tail + [raw.decode("utf-8", "replace").strip()])[-5:]

    def request(self, path, body, timeout):
        with self.lock:
            self.counter += 1
            request_id = "r%d" % self.counter
            slot = {"event": threading.Event(), "answer": None}
            self.pending[request_id] = slot
            if self.closed:
                raise EndpointError("the relay connection is closed: %s" % " ".join(self.stderr_tail)[:300])
            try:
                self.process.stdin.write((json.dumps({"id": request_id, "path": path, "body": body, "timeout": timeout}) + "\n").encode("utf-8"))
                self.process.stdin.flush()
            except OSError as error:
                raise EndpointError("the relay connection failed: %s" % error)
        if not slot["event"].wait(timeout + 5):
            self.pending.pop(request_id, None)
            raise EndpointError("the relay did not answer in time")
        answer = slot["answer"]
        if answer is None:
            raise EndpointError("the relay connection closed: %s" % " ".join(self.stderr_tail)[:300])
        if answer.get("error"):
            raise EndpointError(str(answer["error"])[:300])
        return int(answer.get("status", 0)), answer.get("body")

    def close(self):
        try:
            self.process.stdin.close()
        except OSError:
            pass
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()


def transport_for(spec):
    if spec["kind"] == "http":
        return HttpTransport(spec["baseURL"])
    if spec["kind"] == "stdio":
        return RelayTransport(list(spec["argv"]), spec.get("env"))
    raise EndpointError("unknown teacher transport %r" % spec.get("kind"))


def sequence_digest(tokens):
    return hashlib.sha256((",".join(str(int(t)) for t in tokens)).encode("ascii")).hexdigest()


def _bytes_to_unicode():
    """GPT-2 byte-level BPE alphabet (the inverse maps a token string to its raw bytes)."""
    bs = list(range(ord("!"), ord("~") + 1)) + list(range(ord("¡"), ord("¬") + 1)) + list(range(ord("®"), ord("ÿ") + 1))
    cs = bs[:]
    n = 0
    for b in range(256):
        if b not in bs:
            bs.append(b)
            cs.append(256 + n)
            n += 1
    return dict(zip(bs, [chr(c) for c in cs]))


class StudentVocabulary:
    """Raw bytes of the student's tokens, for comparing with an endpoint's ``bytes`` field."""

    def __init__(self, tokenizer):
        inner = getattr(tokenizer, "_tokenizer", tokenizer)
        self.inner = inner
        self.decoder = {v: k for k, v in _bytes_to_unicode().items()}
        added = getattr(inner, "added_tokens_decoder", {}) or {}
        self.added = {int(i): str(getattr(t, "content", t)) for i, t in added.items()}
        try:
            self.size = len(inner)
        except TypeError:
            self.size = None
        self.cache = {}

    def token_bytes(self, token_id):
        if token_id in self.cache:
            return self.cache[token_id]
        if token_id in self.added:
            value = self.added[token_id].encode("utf-8")
        else:
            text = self.inner.convert_ids_to_tokens(int(token_id))
            if text is None:
                value = None
            elif all(ch in self.decoder for ch in text):
                value = bytes(self.decoder[ch] for ch in text)
            else:
                value = text.encode("utf-8")
        self.cache[token_id] = value
        return value

    def same_bytes(self, token_id, endpoint_bytes):
        """True when the endpoint's bytes for ``token_id`` are the student's. Servers render control
        tokens (the student's added special tokens) as empty text, which is accepted only for those ids."""
        if endpoint_bytes == b"" and token_id in self.added:
            return True
        return endpoint_bytes == self.token_bytes(token_id)


class EndpointTeacher:
    """Scores exact student prefixes on a configured endpoint (one request per scored position)."""

    def __init__(self, transport, model, revision, top_k, vocabulary, request_timeout=60.0, clock=time.monotonic):
        if not 1 <= int(top_k) <= MAX_TOP_K:
            raise EndpointError("top-k must be between 1 and %d for an endpoint teacher" % MAX_TOP_K)
        self.transport = transport
        self.model = model
        self.revision = revision
        self.top_k = int(top_k)
        self.vocabulary = vocabulary
        self.request_timeout = float(request_timeout)
        self.clock = clock
        self.fingerprint = None
        self.requests = 0
        self.seconds = 0.0
        self.errors = 0
        self.error_samples = []
        self.lock = threading.Lock()

    def record_error(self, error):
        with self.lock:
            self.errors += 1
            if len(self.error_samples) < 3:
                self.error_samples.append(str(error)[:300])

    def _position(self, prefix):
        started = self.clock()
        status, body = self.transport.request(
            "/v1/completions",
            {"model": self.model, "prompt": [int(t) for t in prefix], "max_tokens": 1, "logprobs": self.top_k, "temperature": 0, "seed": 0, "cache_prompt": True, "stream": False},
            self.request_timeout,
        )
        with self.lock:
            self.requests += 1
            self.seconds += self.clock() - started
        if status != 200 or not isinstance(body, dict):
            detail = ""
            if isinstance(body, dict):
                detail = json.dumps(body.get("error", body))[:200]
            raise EndpointError("the teacher endpoint answered HTTP %s for a %d-token prefix %s" % (status, len(prefix), detail))
        try:
            entry = body["choices"][0]["logprobs"]["content"][0]
            top = entry["top_logprobs"]
        except (KeyError, IndexError, TypeError):
            raise EndpointError("the answer has no id-bearing top_logprobs (the endpoint must return logprobs.content[].top_logprobs with ids)")
        pairs = []
        vocabulary_ok = True
        for item in top[: self.top_k]:
            token_id = item.get("id")
            logprob = item.get("logprob")
            if not isinstance(token_id, int) or not isinstance(logprob, (int, float)):
                raise EndpointError("a top_logprobs entry has no integer id or numeric logprob")
            if self.vocabulary.size is not None and not 0 <= token_id < self.vocabulary.size:
                vocabulary_ok = False
            elif isinstance(item.get("bytes"), list) and not self.vocabulary.same_bytes(token_id, bytes(item["bytes"])):
                vocabulary_ok = False
            pairs.append((token_id, float(logprob)))
        usage = body.get("usage") or {}
        return {
            "pairs": pairs,
            "model": body.get("model"),
            "fingerprint": body.get("system_fingerprint"),
            "promptTokens": usage.get("prompt_tokens"),
            "vocabularyOK": vocabulary_ok,
        }

    def probe(self, tokens):
        """Pins the server's fingerprint and refuses a different model name or tokenizer before training."""
        problems = []
        for end in range(max(1, len(tokens) - 8), len(tokens)):
            answer = self._position(tokens[:end])
            if answer["model"] != self.model:
                problems.append(("teacher_endpoint_mismatch", "The endpoint reports model %r, not the configured %r." % (answer["model"], self.model)))
                break
            if self.fingerprint is None:
                self.fingerprint = answer["fingerprint"]
            elif answer["fingerprint"] != self.fingerprint:
                problems.append(("teacher_endpoint_mismatch", "The endpoint's system_fingerprint changed during the probe."))
                break
            if answer["promptTokens"] != end:
                problems.append(("alignment_unsupported", "The endpoint counted %r prompt tokens for a %d-token id prompt; it does not score exact token sequences." % (answer["promptTokens"], end)))
                break
            if not answer["vocabularyOK"]:
                problems.append(("tokenizer_mismatch", "The endpoint's token ids carry different bytes than the student's tokenizer."))
                break
        return problems[0] if problems else None

    def score(self, tokens, first):
        """Top-k teacher distributions for positions ``first .. len(tokens) - 2`` of the exact sequence."""
        positions, revision_ok, sequence_ok, vocabulary_ok = [], True, True, True
        for position in range(first, len(tokens) - 1):
            answer = self._position(tokens[: position + 1])
            if answer["model"] != self.model or answer["fingerprint"] != self.fingerprint:
                revision_ok = False
            if answer["promptTokens"] != position + 1:
                sequence_ok = False
            if not answer["vocabularyOK"]:
                vocabulary_ok = False
            positions.append(answer["pairs"])
        return {
            "revisionSHA256": self.revision if revision_ok else None,
            "sequenceSHA256": sequence_digest(tokens) if sequence_ok and vocabulary_ok else "unconfirmed",
            "positions": len(positions),
            "first": first,
            "topk": positions,
        }

    def close(self):
        self.transport.close()


def dense_teacher_logits(topk_positions, first, length, vocab, fill=-1e9):
    """A (1, length, vocab) array holding the teacher's top-k log-probabilities and ``fill`` elsewhere."""
    import numpy as np

    array = np.full((1, length, vocab), fill, dtype=np.float32)
    for offset, pairs in enumerate(topk_positions):
        row = first + offset
        if row >= length:
            break
        for token_id, logprob in pairs:
            if 0 <= token_id < vocab:
                array[0, row, token_id] = logprob
    return array
