# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""Minimal ACP peer for the external-content SDK contract tests."""

import json
import os
import sys
import threading

LOG = os.environ.get("FAKE_EXTERNAL_AGENT_LOG")
write_lock = threading.Lock()
responses_ready = threading.Condition()
responses = {}
next_id = [1000]


def log(value):
    if LOG:
        with open(LOG, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(value) + "\n")


def send(value):
    with write_lock:
        sys.stdout.write(json.dumps(value) + "\n")
        sys.stdout.flush()


def ask(method, params):
    next_id[0] += 1
    request_id = next_id[0]
    send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
    with responses_ready:
        responses_ready.wait_for(lambda: request_id in responses, timeout=10)
        return responses.pop(request_id, None)


def update(text):
    send({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}},
        },
    })


def handle(message):
    method = message.get("method")
    request_id = message.get("id")
    params = message.get("params") or {}
    if method is None:
        with responses_ready:
            responses[request_id] = message
            responses_ready.notify_all()
        return
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": request_id, "result": {"protocolVersion": 1, "agentInfo": {"name": "external-fixture", "version": "1"}, "agentCapabilities": {}, "authMethods": []}})
    elif method == "session/new":
        send({"jsonrpc": "2.0", "id": request_id, "result": {"sessionId": "s1", "modes": {"currentModeId": "build", "availableModes": []}}})
    elif method == "_orvlet/session/external_content":
        threading.Thread(target=handle_external_content, args=(params, request_id), daemon=True).start()
    elif method == "session/prompt":
        send({"jsonrpc": "2.0", "id": request_id, "result": {"stopReason": "end_turn"}})
    elif request_id is not None:
        send({"jsonrpc": "2.0", "id": request_id, "error": {"code": -32601, "message": "Method not found"}})


def handle_external_content(params, request_id):
    log({"external_content": params})
    if params.get("source") == "approval":
        answer = ask(
            "session/request_permission",
            {
                "sessionId": "s1",
                "toolCall": {"toolCallId": "call_1", "title": "Write file", "kind": "edit", "rawInput": {"file_path": "x"}},
                "options": [
                    {"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
                    {"optionId": "deny", "name": "Deny", "kind": "reject_once"},
                ],
                "_meta": {"orvlet/externalContent": {"sources": ["approval"]}},
            },
        )
        log({"permission_answer": answer})
        update("Started safely")
        send({"jsonrpc": "2.0", "id": request_id, "result": {"delivery": "started", "stopReason": "end_turn"}})
    elif params.get("source") == "join":
        send({"jsonrpc": "2.0", "id": request_id, "result": {"delivery": "joined"}})
    else:
        update("Started safely")
        send({"jsonrpc": "2.0", "id": request_id, "result": {"delivery": "started", "stopReason": "end_turn"}})


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        message = json.loads(line)
        log({"received": message})
        handle(message)
    log({"eof": True})


if __name__ == "__main__":
    main()
