# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""JSON-RPC 2.0 over newline-delimited UTF-8 JSON (the ACP stdio transport).

One reader thread parses incoming lines in order. Notifications are handled on the reader thread,
so every `session/update` of a turn is delivered before the `session/prompt` response that follows
it. Requests from the agent (approvals) run on a small worker pool so a slow answer never blocks
the stream.
"""

from __future__ import annotations

import json
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from typing import IO, Any, Callable, Dict, Optional, Set, Union

JsonRpcId = Union[int, str]
NotificationHandler = Callable[[str, Any], None]
RequestHandler = Callable[[str, Any, JsonRpcId], Any]


class OrvletError(Exception):
    """Base class of the SDK's errors."""


class ConnectionClosedError(OrvletError):
    """The agent closed the connection (or exited) before answering."""


class OrvletRpcError(OrvletError):
    """The agent answered a request with a JSON-RPC error."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(f"{message} (code {code})")
        self.code = code
        self.message = message
        self.data = data


class MethodNotFound(Exception):
    """Raised by a request handler for a method the client does not implement."""


class JsonRpcPeer:
    def __init__(
        self,
        reader: IO[bytes],
        writer: IO[bytes],
        on_notification: NotificationHandler,
        on_request: RequestHandler,
        *,
        max_workers: int = 4,
    ) -> None:
        self._reader = reader
        self._writer = writer
        self._on_notification = on_notification
        self._on_request = on_request
        self._write_lock = threading.Lock()
        self._pending: Dict[int, Future] = {}
        self._pending_lock = threading.Lock()
        self._next_id = 1
        self._closed = threading.Event()
        self._withdrawn: Set[JsonRpcId] = set()
        self._workers = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="orvlet-approval")
        self._thread = threading.Thread(target=self._read_loop, name="orvlet-jsonrpc-reader", daemon=True)
        #: Lines that were not JSON-RPC objects; they are ignored.
        self.ignored_lines = 0

    def start(self) -> None:
        self._thread.start()

    @property
    def closed(self) -> bool:
        return self._closed.is_set()

    def wait_closed(self, timeout: Optional[float] = None) -> bool:
        return self._closed.wait(timeout)

    # -- outgoing ---------------------------------------------------------------------------

    def _write(self, message: Dict[str, Any]) -> None:
        data = (json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        with self._write_lock:
            if self._closed.is_set():
                raise ConnectionClosedError("The connection to the Orvlet agent is closed.")
            try:
                self._writer.write(data)
                self._writer.flush()
            except (BrokenPipeError, OSError, ValueError) as error:
                raise ConnectionClosedError("The connection to the Orvlet agent is closed.") from error

    def notify(self, method: str, params: Any) -> None:
        self._write({"jsonrpc": "2.0", "method": method, "params": params})

    def request(self, method: str, params: Any, timeout: Optional[float] = None) -> Any:
        with self._pending_lock:
            request_id = self._next_id
            self._next_id += 1
            future: Future = Future()
            self._pending[request_id] = future
        try:
            self._write({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
            return future.result(timeout=timeout)
        finally:
            with self._pending_lock:
                self._pending.pop(request_id, None)

    # -- incoming ---------------------------------------------------------------------------

    def _read_loop(self) -> None:
        try:
            while True:
                line = self._reader.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                try:
                    message = json.loads(text)
                except ValueError:
                    self.ignored_lines += 1
                    continue
                if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
                    self.ignored_lines += 1
                    continue
                self._dispatch(message)
        except (OSError, ValueError):
            pass
        finally:
            self._close()

    def _dispatch(self, message: Dict[str, Any]) -> None:
        method = message.get("method")
        has_id = "id" in message
        if isinstance(method, str):
            if not has_id:
                if method == "$/cancel_request":
                    params = message.get("params")
                    if isinstance(params, dict) and isinstance(params.get("requestId"), (int, str)):
                        self._withdrawn.add(params["requestId"])
                try:
                    self._on_notification(method, message.get("params"))
                except Exception:  # noqa: BLE001 - a handler error never stops the stream
                    pass
                return
            request_id = message.get("id")
            if not isinstance(request_id, (int, str)):
                return
            self._workers.submit(self._answer, method, message.get("params"), request_id)
            return
        if has_id and ("result" in message or "error" in message):
            request_id = message.get("id")
            with self._pending_lock:
                future = self._pending.get(request_id) if isinstance(request_id, int) else None
            if future is None or future.done():
                return
            error = message.get("error")
            if isinstance(error, dict):
                code = error.get("code")
                future.set_exception(
                    OrvletRpcError(
                        code if isinstance(code, int) else -32603,
                        str(error.get("message", "Agent error")),
                        error.get("data"),
                    )
                )
            else:
                future.set_result(message.get("result"))

    def _answer(self, method: str, params: Any, request_id: JsonRpcId) -> None:
        try:
            result = self._on_request(method, params, request_id)
            response: Dict[str, Any] = {"jsonrpc": "2.0", "id": request_id, "result": result}
        except MethodNotFound:
            response = {"jsonrpc": "2.0", "id": request_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}
        except Exception as error:  # noqa: BLE001 - reported to the agent, which fails closed
            response = {"jsonrpc": "2.0", "id": request_id, "error": {"code": -32603, "message": str(error) or "Client error"}}
        if request_id in self._withdrawn:
            # The agent withdrew the request ($/cancel_request); a late answer is not sent.
            self._withdrawn.discard(request_id)
            return
        try:
            self._write(response)
        except ConnectionClosedError:
            pass

    def is_withdrawn(self, request_id: JsonRpcId) -> bool:
        return request_id in self._withdrawn

    def _close(self) -> None:
        if self._closed.is_set():
            return
        self._closed.set()
        with self._pending_lock:
            pending = list(self._pending.values())
        for future in pending:
            if not future.done():
                future.set_exception(ConnectionClosedError("The Orvlet agent closed the connection before answering."))
        self._workers.shutdown(wait=False, cancel_futures=True)

    def close(self) -> None:
        self._close()
