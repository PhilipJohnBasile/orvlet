# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""BridgeClient against a fake bridge on a Unix socket in a private temporary folder."""

import json
import os
import shutil
import socket
import tempfile
import threading

import pytest

from orvlet.mcp_bridge import BridgeClient, BridgeError, read_bridge_file

TOKEN = "t" * 43


class FakeBridge:
    def __init__(self, answer):
        # A short private folder: a socket path must fit in 103 bytes on macOS.
        self.dir = tempfile.mkdtemp(prefix="ovb")
        os.chmod(self.dir, 0o700)
        self.socket_path = os.path.join(self.dir, "b.sock")
        self.bridge_file = os.path.join(self.dir, "bridge.json")
        self.answer = answer
        self.received = []
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(self.socket_path)
        os.chmod(self.socket_path, 0o600)
        self.server.listen(4)
        self.write_file(0o600)
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def write_file(self, mode, token=TOKEN):
        with open(self.bridge_file, "w", encoding="utf-8") as handle:
            json.dump({"version": 1, "socketPath": self.socket_path, "token": token, "pid": os.getpid()}, handle)
        os.chmod(self.bridge_file, mode)

    def serve(self):
        while True:
            try:
                connection, _ = self.server.accept()
            except OSError:
                return
            with connection:
                reader = connection.makefile("rb")
                hello = json.loads(reader.readline())
                self.received.append(hello)
                if hello.get("token") != TOKEN:
                    connection.sendall(b'{"type":"error","code":"unauthorized","message":"Unauthorized"}\n')
                    continue
                connection.sendall(b'{"type":"welcome","version":1,"host":{"name":"Orvlet","version":"test"}}\n')
                request = json.loads(reader.readline())
                self.received.append(request)
                response = {"type": "response", "id": request["id"], **self.answer(request)}
                connection.sendall((json.dumps(response) + "\n").encode())

    def close(self):
        self.server.close()
        shutil.rmtree(self.dir, ignore_errors=True)


@pytest.fixture()
def bridge():
    def answer(request):
        if request["method"] == "tasks.list":
            return {"ok": True, "result": {"tasks": [{"taskId": "t1", "title": "Fix", "workspace": "/w"}]}}
        if request["method"] == "tasks.start":
            return {"ok": False, "error": {"code": "refused", "message": "The user declined in Orvlet."}}
        return {"ok": True, "result": {"knowledgeSearch": False}}

    fake = FakeBridge(answer)
    yield fake
    fake.close()


def test_handshake_request_and_error_mapping(bridge):
    client = BridgeClient(bridge.bridge_file, client_name="pytest")
    assert client.tasks() == [{"taskId": "t1", "title": "Fix", "workspace": "/w"}]
    hello, request = bridge.received[0], bridge.received[1]
    assert hello["type"] == "hello" and hello["version"] == 1 and hello["token"] == TOKEN
    assert hello["client"]["name"] == "pytest"
    assert request == {"type": "request", "id": "1", "method": "tasks.list", "params": {}}
    with pytest.raises(BridgeError) as refused:
        client.start_task("/w", "Fix the build", mode="ask")
    assert refused.value.code == "refused"
    assert bridge.received[-1]["params"] == {"workspace": "/w", "prompt": "Fix the build", "mode": "ask"}
    with pytest.raises(BridgeError) as bad_mode:
        client.start_task("/w", "Fix the build", mode="yolo")
    assert bad_mode.value.code == "invalid_params"
    assert "t" * 43 not in repr(read_bridge_file(bridge.bridge_file)), "the token is never shown"


def test_a_wrong_token_is_unauthorized(bridge):
    bridge.write_file(0o600, token="x" * 43)
    with pytest.raises(BridgeError) as error:
        BridgeClient(bridge.bridge_file).capabilities()
    assert error.value.code == "unauthorized"


def test_unsafe_or_missing_bridge_files_are_refused(bridge):
    bridge.write_file(0o644)
    with pytest.raises(BridgeError) as readable:
        BridgeClient(bridge.bridge_file).capabilities()
    assert readable.value.code == "unsafe"
    bridge.write_file(0o600)
    link = os.path.join(bridge.dir, "link.json")
    os.symlink(bridge.bridge_file, link)
    with pytest.raises(BridgeError) as linked:
        BridgeClient(link).capabilities()
    assert linked.value.code == "unsafe"
    with pytest.raises(BridgeError) as missing:
        BridgeClient(os.path.join(bridge.dir, "missing.json")).capabilities()
    assert missing.value.code == "not_running"
    assert len([item for item in bridge.received if item.get("type") == "hello"]) == 0, "nothing was sent"
