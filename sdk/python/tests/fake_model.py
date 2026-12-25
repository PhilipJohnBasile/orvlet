# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""A scripted OpenAI-compatible Chat Completions server on 127.0.0.1 for the real-CLI tests.

Requests that offer tools (agent turns) consume the script; side requests (titles, memory) get a
fixed short answer. Same behavior as apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts.
"""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import List, Optional


class FakeModel:
    def __init__(self) -> None:
        self.script: List[dict] = []
        self.turn_requests: List[dict] = []
        # Bodies of post-turn memory extraction subagent requests (never scripted).
        self.memory_requests: List[dict] = []
        # Compaction summary requests (recognized by the runtime's compaction prompt) get this text
        # instead of consuming the script.
        self.compaction_text = "<summary>Fixture compaction summary.</summary>"
        self.compaction_requests: List[dict] = []
        # When set, compaction summary requests wait for this event (a held, non-guidable turn).
        self.compaction_gate: Optional[threading.Event] = None
        self._lock = threading.Lock()
        model = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args) -> None:  # keep test output quiet
                return

            def do_POST(self) -> None:  # noqa: N802 - http.server API
                length = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}")
                offers_tools = isinstance(body.get("tools"), list) and len(body["tools"]) > 0
                # The post-turn memory extraction subagent forks the main tool list; like the
                # TypeScript ACP harnesses, it gets a fixed answer and never consumes the script.
                last = (body.get("messages") or [{}])[-1]
                if offers_tools and last.get("role") == "user" and "memory extraction subagent" in json.dumps(last.get("content")):
                    offers_tools = False
                    with model._lock:
                        model.memory_requests.append(body)
                compaction = "Respond with TEXT ONLY. Do NOT call any tools" in json.dumps(body.get("messages") or [])
                with model._lock:
                    if compaction:
                        model.compaction_requests.append(body)
                        step = {"text": [model.compaction_text]}
                        if model.compaction_gate is not None:
                            step["gate"] = model.compaction_gate
                    elif offers_tools:
                        model.turn_requests.append(body)
                        step = model.script.pop(0) if model.script else {"text": ["Done."]}
                    else:
                        step = {"text": ["Nothing to save."]} if body.get("stream") else {"text": ["Fixture title"]}
                # An optional threading.Event holds this agent request open (a running turn).
                gate = step.get("gate")
                if gate is not None and not gate.wait(60):
                    raise RuntimeError("The fake model gate was not released.")
                base ={"id": "fixture", "created": 1, "model": "fixture-model", "object": "chat.completion.chunk"}
                if not body.get("stream"):
                    text = "".join(step.get("text", ["Fixture"]))
                    payload = json.dumps({
                        **base,
                        "object": "chat.completion",
                        "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
                        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
                    }).encode()
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                chunks = []

                def delta(value: dict, finish: Optional[str] = None) -> None:
                    chunks.append({**base, "choices": [{"index": 0, "delta": value, "finish_reason": finish}]})

                if "text" in step:
                    for piece in step["text"]:
                        delta({"content": piece})
                    delta({}, "stop")
                else:
                    call = step["tool_call"]
                    delta({
                        "role": "assistant",
                        "tool_calls": [{"index": 0, "id": call["id"], "type": "function", "function": {"name": call["name"], "arguments": json.dumps(call["arguments"])}}],
                    })
                    delta({}, "tool_calls")
                chunks.append({**base, "choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}})
                payload = "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n"
                data = payload.encode()
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, name="fake-model", daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
