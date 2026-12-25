# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Stdio relay to a teacher server on a runner's own loopback (row 1554,
specs/teacher-distillation-v153.md, "External teacher routes").

Orvlet starts this file on the user's runner through one SSH connection (``python
orvlet_teacher_relay.py --port N``). Each stdin line is one JSON request ``{"id", "path", "body"}``;
the relay POSTs ``body`` to ``http://127.0.0.1:N<path>`` (or GETs it when ``body`` is null) and writes
one JSON line ``{"id", "status", "body"}`` per answer, in completion order. Only the paths below are
relayed and only to 127.0.0.1 on the port given at start, so the connection cannot reach anything
else. Standard library only; ends when stdin closes.
"""

import json
import sys
import threading
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ALLOWED_PATHS = ("/v1/completions", "/v1/models", "/props", "/health")
MAX_RESPONSE_BYTES = 16 * 1024 * 1024
WORKERS = 16


def main(argv):
    if len(argv) != 2 or argv[0] != "--port" or not argv[1].isdigit() or not 0 < int(argv[1]) < 65536:
        sys.stderr.write("usage: orvlet_teacher_relay.py --port N\n")
        return 2
    base = "http://127.0.0.1:%d" % int(argv[1])
    lock = threading.Lock()

    def answer(payload):
        line = json.dumps(payload, separators=(",", ":")) + "\n"
        with lock:
            sys.stdout.write(line)
            sys.stdout.flush()

    def relay(request):
        request_id = request.get("id")
        path = request.get("path")
        if path not in ALLOWED_PATHS:
            return answer({"id": request_id, "status": 0, "error": "path not allowed"})
        body = request.get("body")
        data = None if body is None else json.dumps(body).encode("utf-8")
        http = urllib.request.Request(base + path, data=data, method="GET" if data is None else "POST", headers={"content-type": "application/json"})
        try:
            with urllib.request.urlopen(http, timeout=float(request.get("timeout", 120))) as response:
                raw = response.read(MAX_RESPONSE_BYTES + 1)
                status = response.status
        except urllib.error.HTTPError as error:
            raw, status = error.read(MAX_RESPONSE_BYTES + 1), error.code
        except Exception as error:  # connection refused, timeout
            return answer({"id": request_id, "status": 0, "error": str(error)[:300]})
        if len(raw) > MAX_RESPONSE_BYTES:
            return answer({"id": request_id, "status": 0, "error": "response too large"})
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else None
        except ValueError:
            return answer({"id": request_id, "status": status, "error": "response was not JSON"})
        answer({"id": request_id, "status": status, "body": parsed})

    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                request = json.loads(line)
            except ValueError:
                answer({"id": None, "status": 0, "error": "request was not JSON"})
                continue
            if isinstance(request, dict):
                pool.submit(relay, request)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
