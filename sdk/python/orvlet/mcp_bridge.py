# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""Client of a running Orvlet app's MCP bridge (specs/mcp-server-mode.md).

The bridge exists only while Settings → MCP → "Use Orvlet from other apps" is on. It is a Unix
socket in a private folder; the bridge file carries a per-start token. One connection per call, no
retries. New tasks are confirmed by the user in Orvlet and run in Ask before changes or Plan; the
bridge offers no Full access and no way to answer approvals, and neither does this client.
"""

from __future__ import annotations

import json
import os
import socket
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import __version__

BRIDGE_PROTOCOL_VERSION = 1
MAX_LINE_BYTES = 64 * 1024
BRIDGE_FILE_ENV = "ORVLET_MCP_BRIDGE_FILE"
NOT_RUNNING_MESSAGE = 'Orvlet is not running, or "Use Orvlet from other apps" is off (Settings → MCP). Nothing was done.'


class BridgeError(Exception):
    """A refused or failed bridge call; ``code`` is the bridge's error code or a client code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class BridgeFile:
    socket_path: str
    token: str = ""  # never printed; excluded from repr below
    pid: int = 0

    def __repr__(self) -> str:
        return f"BridgeFile(socket_path={self.socket_path!r}, pid={self.pid})"


def resolve_bridge_file_path(env: Optional[Dict[str, str]] = None) -> str:
    environment = os.environ if env is None else env
    explicit = (environment.get(BRIDGE_FILE_ENV) or "").strip()
    if explicit:
        return explicit
    user_data = (environment.get("ORVLET_DESKTOP_USER_DATA_DIR") or "").strip()
    if user_data:
        return os.path.join(user_data, "mcp-bridge", "bridge.json")
    return str(Path.home() / "Library" / "Application Support" / "Orvlet" / "mcp-bridge" / "bridge.json")


def read_bridge_file(path: str) -> BridgeFile:
    """Reads and checks the bridge file and its socket like `orvlet mcp serve` does."""
    try:
        info = os.lstat(path)
    except OSError:
        raise BridgeError("not_running", NOT_RUNNING_MESSAGE) from None
    uid = os.getuid()
    if not stat.S_ISREG(info.st_mode):
        raise BridgeError("unsafe", "The Orvlet bridge file is not a regular file. Nothing was done.")
    if info.st_uid != uid:
        raise BridgeError("unsafe", "The Orvlet bridge file belongs to another user. Nothing was done.")
    if info.st_mode & 0o077:
        raise BridgeError(
            "unsafe",
            'The Orvlet bridge file can be read by other users. Turn "Use Orvlet from other apps" off and on again. Nothing was done.',
        )
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        raise BridgeError("not_running", NOT_RUNNING_MESSAGE) from None
    if (
        not isinstance(data, dict)
        or data.get("version") != BRIDGE_PROTOCOL_VERSION
        or not isinstance(data.get("socketPath"), str)
        or not isinstance(data.get("token"), str)
        or not 32 <= len(data["token"]) <= 128
        or not isinstance(data.get("pid"), int)
    ):
        raise BridgeError("not_running", NOT_RUNNING_MESSAGE)
    try:
        socket_info = os.lstat(data["socketPath"])
    except OSError:
        raise BridgeError("not_running", NOT_RUNNING_MESSAGE) from None
    if not stat.S_ISSOCK(socket_info.st_mode) or socket_info.st_uid != uid:
        raise BridgeError("unsafe", "The Orvlet bridge socket is not private. Nothing was done.")
    return BridgeFile(socket_path=data["socketPath"], token=data["token"], pid=data["pid"])


class BridgeClient:
    def __init__(self, bridge_file: Optional[str] = None, client_name: str = "orvlet-python", timeout: float = 60.0) -> None:
        self.bridge_file = bridge_file or resolve_bridge_file_path()
        self.client_name = client_name[:100]
        self.timeout = timeout

    def call(self, method: str, params: Optional[Dict[str, Any]] = None) -> Any:
        """One request on a fresh connection. Raises BridgeError."""
        bridge = read_bridge_file(self.bridge_file)
        try:
            connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            connection.settimeout(self.timeout)
            connection.connect(bridge.socket_path)
        except OSError:
            raise BridgeError("not_running", NOT_RUNNING_MESSAGE) from None
        with connection:
            reader = connection.makefile("rb")
            try:
                self._send(connection, {
                    "type": "hello",
                    "version": BRIDGE_PROTOCOL_VERSION,
                    "token": bridge.token,
                    "client": {"name": self.client_name, "version": __version__},
                })
                welcome = self._read(reader)
                if welcome.get("type") == "error":
                    code = str(welcome.get("code", "internal"))
                    if code == "unauthorized":
                        raise BridgeError(
                            code,
                            'Orvlet refused the connection. Turn "Use Orvlet from other apps" off and on again. Nothing was done.',
                        )
                    raise BridgeError(code, str(welcome.get("message", "Orvlet refused the connection.")))
                if welcome.get("type") != "welcome" or welcome.get("version") != BRIDGE_PROTOCOL_VERSION:
                    raise BridgeError("internal", "Orvlet sent a message this client does not understand.")
                self._send(connection, {"type": "request", "id": "1", "method": method, "params": params or {}})
                response = self._read(reader)
            except socket.timeout:
                raise BridgeError("unavailable", "Orvlet did not answer. Nothing was retried.") from None
            finally:
                reader.close()
        if response.get("type") == "error":
            raise BridgeError(str(response.get("code", "internal")), str(response.get("message", "Orvlet refused the request.")))
        if response.get("type") != "response" or response.get("id") != "1":
            raise BridgeError("internal", "Orvlet answered out of order.")
        if response.get("ok") is True:
            return response.get("result")
        error = response.get("error") if isinstance(response.get("error"), dict) else {}
        raise BridgeError(str(error.get("code", "internal")), str(error.get("message", "The request failed.")))

    @staticmethod
    def _send(connection: socket.socket, message: Dict[str, Any]) -> None:
        data = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(data) > MAX_LINE_BYTES:
            raise BridgeError("invalid_params", "The request is too large for the Orvlet bridge.")
        connection.sendall(data + b"\n")

    @staticmethod
    def _read(reader: Any) -> Dict[str, Any]:
        line = reader.readline(MAX_LINE_BYTES + 2)
        if not line:
            raise BridgeError("unavailable", "Orvlet closed the connection. Nothing was retried.")
        if len(line) > MAX_LINE_BYTES + 1:
            raise BridgeError("internal", "Orvlet sent an answer that is too large.")
        try:
            message = json.loads(line.decode("utf-8"))
        except ValueError:
            raise BridgeError("internal", "Orvlet sent a message this client does not understand.") from None
        if not isinstance(message, dict):
            raise BridgeError("internal", "Orvlet sent a message this client does not understand.")
        return message

    # -- methods (specs/mcp-server-mode.md "Bridge methods") ---------------------------------

    def capabilities(self) -> Dict[str, Any]:
        return self.call("capabilities")

    def workspaces(self) -> List[Dict[str, Any]]:
        return list(self.call("workspaces.list").get("workspaces", []))

    def tasks(self, workspace: Optional[str] = None) -> List[Dict[str, Any]]:
        return list(self.call("tasks.list", {"workspace": workspace} if workspace else {}).get("tasks", []))

    def read_task(self, task_id: str) -> Dict[str, Any]:
        return self.call("tasks.read", {"taskId": task_id}).get("task", {})

    def start_task(self, workspace: str, prompt: str, mode: str = "ask") -> Dict[str, Any]:
        """Asks the user in Orvlet to start a task; ``mode`` is ``ask`` or ``plan`` only."""
        if mode not in ("ask", "plan"):
            raise BridgeError("invalid_params", "A task started from another app runs in Ask before changes (ask) or Plan (plan).")
        return self.call("tasks.start", {"workspace": workspace, "prompt": prompt, "mode": mode})

    def models(self) -> List[Dict[str, Any]]:
        return list(self.call("models.list").get("models", []))

    def search_knowledge(self, query: str, limit: int = 5) -> List[Dict[str, Any]]:
        return list(self.call("knowledge.search", {"query": query, "limit": limit}).get("results", []))
