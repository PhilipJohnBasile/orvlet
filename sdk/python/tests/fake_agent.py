# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""A scripted ACP agent for SDK tests: speaks newline-delimited JSON-RPC on stdin/stdout.

The prompt text selects a script. Everything the agent receives is appended to the log file named
by FAKE_AGENT_LOG so tests can check what the SDK sent.
"""

import json
import os
import sys
import threading
import time

LOG = os.environ.get("FAKE_AGENT_LOG")
write_lock = threading.Lock()
responses = {}
responses_ready = threading.Condition()
next_id = [1000]


def log(entry):
    if LOG:
        with open(LOG, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry) + "\n")


def send(message):
    with write_lock:
        sys.stdout.write(json.dumps(message) + "\n")
        sys.stdout.flush()


def update(session_id, payload):
    send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": session_id, "update": payload}})


def ask(method, params, wait=True):
    next_id[0] += 1
    request_id = next_id[0]
    send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
    if not wait:
        return request_id, None
    with responses_ready:
        responses_ready.wait_for(lambda: request_id in responses, timeout=10)
        return request_id, responses.pop(request_id, None)


OPTIONS = [
    {"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
    {"optionId": "allow_project", "name": "Always allow in this project", "kind": "allow_always"},
    {"optionId": "deny", "name": "Deny", "kind": "reject_once"},
]


def permission_params(session_id, call_id):
    return {
        "sessionId": session_id,
        "toolCall": {"toolCallId": call_id, "title": "Write notes.txt", "kind": "edit", "status": "pending", "rawInput": {"file_path": "notes.txt"}},
        "options": OPTIONS,
    }


def run_prompt(request_id, params):
    session_id = params["sessionId"]
    text = "".join(block.get("text", "") for block in params.get("prompt", []) if block.get("type") == "text")
    if text == "hello":
        sys.stdout.write("this line is not JSON\n")
        sys.stdout.flush()
        update(session_id, {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Thinking"}})
        update(session_id, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Hello "}, "messageId": "m1"})
        update(session_id, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "there"}, "messageId": "m1"})
        update(session_id, {"sessionUpdate": "future_update_kind", "anything": 1})
        update(session_id, {"sessionUpdate": "plan", "entries": [{"content": "Say hello", "priority": "high", "status": "completed"}]})
        update(session_id, {"sessionUpdate": "usage_update", "used": 10, "size": 1000})
        send({"jsonrpc": "2.0", "id": request_id, "result": {"stopReason": "end_turn"}})
        return
    if text == "write":
        update(session_id, {"sessionUpdate": "tool_call", "toolCallId": "call_1", "title": "Write notes.txt", "kind": "edit", "status": "pending", "rawInput": {"file_path": "notes.txt"}})
        _, answer = ask("session/request_permission", permission_params(session_id, "call_1"))
        log({"permission_answer": answer})
        outcome = (answer or {}).get("result", {}).get("outcome", {}) if isinstance(answer, dict) else {}
        approved = outcome.get("outcome") == "selected" and outcome.get("optionId") == "allow_once"
        update(session_id, {"sessionUpdate": "tool_call_update", "toolCallId": "call_1", "status": "completed" if approved else "failed"})
        send({"jsonrpc": "2.0", "id": request_id, "result": {"stopReason": "end_turn"}})
        return
    if text == "withdraw":
        permission_id, _ = ask("session/request_permission", permission_params(session_id, "call_2"), wait=False)
        time.sleep(0.3)
        send({"jsonrpc": "2.0", "method": "$/cancel_request", "params": {"requestId": permission_id}})
        time.sleep(1.2)
        with responses_ready:
            log({"withdrawn_answered": permission_id in responses})
        send({"jsonrpc": "2.0", "id": request_id, "result": {"stopReason": "cancelled"}})
        return
    if text == "fs":
        _, answer = ask("fs/read_text_file", {"sessionId": session_id, "path": "/etc/hosts"})
        log({"fs_answer": answer})
        send({"jsonrpc": "2.0", "id": request_id, "result": {"stopReason": "end_turn"}})
        return
    send({"jsonrpc": "2.0", "id": request_id, "error": {"code": -32603, "message": f"unknown script: {text}"}})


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
        version = int(os.environ.get("FAKE_AGENT_PROTOCOL", "1"))
        send({
            "jsonrpc": "2.0",
            "id": request_id,
            "result": {
                "protocolVersion": version,
                "agentCapabilities": {"loadSession": True},
                "agentInfo": {"name": "fake", "title": "Fake agent", "version": "0"},
                "authMethods": [],
            },
        })
    elif method == "session/new":
        send({
            "jsonrpc": "2.0",
            "id": request_id,
            "result": {
                "sessionId": "s1",
                "modes": {"currentModeId": "build", "availableModes": [{"id": "build", "name": "Ask before changes"}, {"id": "plan", "name": "Plan"}]},
            },
        })
    elif method == "session/list":
        send({"jsonrpc": "2.0", "id": request_id, "result": {"sessions": [{"sessionId": "s1", "cwd": params.get("cwd"), "title": "Hi", "updatedAt": "2026-09-01T00:00:00.000Z"}]}})
    elif method == "session/prompt":
        threading.Thread(target=run_prompt, args=(request_id, params), daemon=True).start()
    elif method == "session/cancel":
        pass
    elif request_id is not None:
        send({"jsonrpc": "2.0", "id": request_id, "error": {"code": -32601, "message": "Method not found"}})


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
