# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""Drive the Orvlet agent CLI (``orvlet acp``) over its stdio JSON-RPC protocol.

See ``specs/python-sdk.md`` and ``specs/acp.md`` in the Orvlet repository.
"""

from __future__ import annotations

import os
import queue
import shutil
import signal
import subprocess
import threading
import unicodedata
from collections import deque
from typing import Any, Callable, Dict, Iterator, List, Mapping, Optional, Sequence, Union

from . import __version__
from ._jsonrpc import ConnectionClosedError, JsonRpcId, JsonRpcPeer, MethodNotFound, OrvletError
from .approvals import ApprovalHandler, deny_all
from .types import (
    AgentInfo,
    ApprovalDecision,
    ContentBlock,
    ExternalContentResult,
    InitializeResult,
    PermissionRequest,
    PromptResult,
    Session,
    SessionEvent,
    SessionInfo,
    parse_session_update,
    prompt_blocks,
)

PROTOCOL_VERSION = 1
STDERR_LIMIT_BYTES = 64 * 1024
EventCallback = Callable[[SessionEvent], None]


def _utf16_length(value: str) -> int:
    """Matches JavaScript string length used by the ACP request schema."""
    return len(value.encode("utf-16-le", "surrogatepass")) // 2


class ProtocolError(OrvletError):
    """The agent speaks a protocol version this SDK does not support."""


def resolve_cli_command(command: Optional[Sequence[str]] = None, env: Optional[Mapping[str, str]] = None) -> List[str]:
    """The argument list that starts the Orvlet CLI, without the ``acp`` subcommand."""
    if command:
        return list(command)
    environment = os.environ if env is None else env
    explicit = (environment.get("ORVLET_CLI") or "").strip()
    if explicit:
        if explicit.endswith((".cjs", ".js", ".mjs")):
            node = shutil.which("node", path=environment.get("PATH")) or "node"
            return [node, explicit]
        return [explicit]
    found = shutil.which("orvlet", path=environment.get("PATH"))
    if found:
        return [found]
    raise OrvletError(
        "The Orvlet CLI was not found. Pass command=[...], set ORVLET_CLI to orvlet.cjs or an executable, or put orvlet on PATH."
    )


class _StderrTail:
    def __init__(self, stream: Any) -> None:
        self._chunks: deque = deque()
        self._size = 0
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._drain, args=(stream,), name="orvlet-stderr", daemon=True)
        self._thread.start()

    def _drain(self, stream: Any) -> None:
        try:
            for chunk in iter(lambda: stream.read1(4096) if hasattr(stream, "read1") else stream.read(4096), b""):
                with self._lock:
                    self._chunks.append(chunk)
                    self._size += len(chunk)
                    while self._size > STDERR_LIMIT_BYTES and self._chunks:
                        self._size -= len(self._chunks.popleft())
        except (OSError, ValueError):
            pass

    def text(self) -> str:
        with self._lock:
            return b"".join(self._chunks).decode("utf-8", errors="replace")


class OrvletClient:
    """A connection to one ``orvlet acp`` process.

    Every tool approval goes to ``approval_handler``. Without one, every request is denied: the SDK
    never approves anything by itself.
    """

    def __init__(
        self,
        command: Optional[Sequence[str]] = None,
        *,
        env: Optional[Mapping[str, str]] = None,
        cwd: Optional[str] = None,
        approval_handler: Optional[ApprovalHandler] = None,
        model: Optional[str] = None,
        client_name: str = "orvlet-python",
    ) -> None:
        self._command = resolve_cli_command(command, env)
        self._env = dict(env) if env is not None else None
        self._cwd = cwd
        self._model = model
        self._client_name = client_name
        self.approval_handler: ApprovalHandler = approval_handler or deny_all
        self._process: Optional[subprocess.Popen] = None
        self._peer: Optional[JsonRpcPeer] = None
        self._stderr: Optional[_StderrTail] = None
        self._listeners: Dict[str, List[EventCallback]] = {}
        self._listeners_lock = threading.Lock()
        self.initialize_result: Optional[InitializeResult] = None
        #: Exceptions raised by event callbacks and approval handlers (they never stop a turn).
        self.callback_errors: List[BaseException] = []

    # -- lifecycle --------------------------------------------------------------------------

    def __enter__(self) -> "OrvletClient":
        self.start()
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()

    def start(self) -> InitializeResult:
        if self._process is not None:
            raise OrvletError("The client is already started.")
        args = [*self._command, "acp", *(["--model", self._model] if self._model else [])]
        self._process = subprocess.Popen(
            args,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=self._env,
            cwd=self._cwd,
            start_new_session=True,
        )
        assert self._process.stdin and self._process.stdout and self._process.stderr
        self._stderr = _StderrTail(self._process.stderr)
        self._peer = JsonRpcPeer(self._process.stdout, self._process.stdin, self._on_notification, self._on_request)
        self._peer.start()
        try:
            return self.initialize()
        except BaseException:
            self.close()
            raise

    def initialize(self) -> InitializeResult:
        result = self._request(
            "initialize",
            {
                "protocolVersion": PROTOCOL_VERSION,
                "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
                "clientInfo": {"name": self._client_name, "version": __version__},
            },
            timeout=120,
        )
        version = result.get("protocolVersion") if isinstance(result, dict) else None
        if version != PROTOCOL_VERSION:
            raise ProtocolError(f"The agent answered protocol version {version!r}; this SDK speaks version {PROTOCOL_VERSION}.")
        info = result.get("agentInfo") if isinstance(result.get("agentInfo"), dict) else None
        capabilities = result.get("agentCapabilities") if isinstance(result.get("agentCapabilities"), dict) else {}
        self.initialize_result = InitializeResult(
            protocol_version=version,
            agent_info=AgentInfo(name=str(info.get("name", "")), title=info.get("title"), version=info.get("version")) if info else None,
            load_session=capabilities.get("loadSession") is True,
            raw=result,
        )
        return self.initialize_result

    def close(self, timeout: float = 10.0) -> None:
        """Closes stdin (the agent closes its sessions and exits), then stops the process if needed."""
        process = self._process
        if process is None:
            return
        try:
            if process.stdin and not process.stdin.closed:
                process.stdin.close()
        except OSError:
            pass
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self._signal_group(signal.SIGTERM)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self._signal_group(signal.SIGKILL)
                process.wait(timeout=5)
        if self._peer is not None:
            self._peer.close()
        for stream in (process.stdout, process.stderr):
            try:
                if stream:
                    stream.close()
            except OSError:
                pass

    def _signal_group(self, signum: int) -> None:
        process = self._process
        if process is None or process.poll() is not None:
            return
        try:
            os.killpg(process.pid, signum)
        except (ProcessLookupError, PermissionError):
            try:
                process.send_signal(signum)
            except ProcessLookupError:
                pass

    @property
    def stderr(self) -> str:
        """The last 64 KiB the agent wrote to stderr (logs and diagnostics)."""
        return self._stderr.text() if self._stderr else ""

    @property
    def ignored_lines(self) -> int:
        return self._peer.ignored_lines if self._peer else 0

    # -- requests ---------------------------------------------------------------------------

    def _request(self, method: str, params: Any, timeout: Optional[float] = None) -> Any:
        if self._peer is None:
            raise OrvletError("Start the client first (use it as a context manager or call start()).")
        try:
            return self._peer.request(method, params, timeout=timeout)
        except ConnectionClosedError as error:
            tail = self.stderr.strip().splitlines()[-5:]
            detail = ("\n" + "\n".join(tail)) if tail else ""
            raise ConnectionClosedError(f"{error}{detail}") from None

    def new_session(self, cwd: str, mcp_servers: Sequence[Mapping[str, Any]] = ()) -> Session:
        result = self._request("session/new", {"cwd": cwd, "mcpServers": list(mcp_servers)}, timeout=120)
        return Session.from_wire(result or {}, cwd)

    def load_session(self, session_id: str, cwd: str, mcp_servers: Sequence[Mapping[str, Any]] = ()) -> Session:
        result = self._request("session/load", {"sessionId": session_id, "cwd": cwd, "mcpServers": list(mcp_servers)}, timeout=120)
        return Session.from_wire({**(result or {}), "sessionId": session_id}, cwd)

    def resume_session(self, session_id: str, cwd: str, mcp_servers: Sequence[Mapping[str, Any]] = ()) -> Session:
        result = self._request("session/resume", {"sessionId": session_id, "cwd": cwd, "mcpServers": list(mcp_servers)}, timeout=120)
        return Session.from_wire({**(result or {}), "sessionId": session_id}, cwd)

    def list_sessions(self, cwd: str) -> List[SessionInfo]:
        result = self._request("session/list", {"cwd": cwd}, timeout=60) or {}
        sessions = result.get("sessions") if isinstance(result, dict) else None
        return [SessionInfo.from_wire(item) for item in (sessions or []) if isinstance(item, dict)]

    def set_mode(self, session_id: str, mode_id: str) -> None:
        self._request("session/set_mode", {"sessionId": session_id, "modeId": mode_id}, timeout=60)

    def cancel(self, session_id: str) -> None:
        if self._peer is None:
            raise OrvletError("Start the client first.")
        self._peer.notify("session/cancel", {"sessionId": session_id})

    def close_session(self, session_id: str) -> None:
        self._request("session/close", {"sessionId": session_id}, timeout=60)

    def add_listener(self, session_id: str, callback: EventCallback) -> Callable[[], None]:
        """Calls ``callback`` for every update of the session; returns a function that removes it."""
        with self._listeners_lock:
            self._listeners.setdefault(session_id, []).append(callback)

        def remove() -> None:
            with self._listeners_lock:
                callbacks = self._listeners.get(session_id, [])
                if callback in callbacks:
                    callbacks.remove(callback)

        return remove

    def prompt(
        self,
        session_id: str,
        prompt: Union[str, Sequence[ContentBlock]],
        on_event: Optional[EventCallback] = None,
        timeout: Optional[float] = None,
    ) -> PromptResult:
        """Sends one prompt and waits for the turn to end. Every update of the turn arrives first."""
        events: List[SessionEvent] = []

        def collect(event: SessionEvent) -> None:
            events.append(event)
            if on_event is not None:
                on_event(event)

        remove = self.add_listener(session_id, collect)
        try:
            result = self._request("session/prompt", {"sessionId": session_id, "prompt": prompt_blocks(prompt)}, timeout=timeout)
        finally:
            remove()
        stop_reason = result.get("stopReason") if isinstance(result, dict) else None
        return PromptResult(stop_reason=str(stop_reason), events=tuple(events))

    def add_external_content(
        self,
        session_id: str,
        content: str,
        *,
        source: str,
        on_event: Optional[EventCallback] = None,
        timeout: Optional[float] = None,
    ) -> ExternalContentResult:
        """Adds untrusted outside text without treating it as a user prompt or approval.

        The text joins the active turn as guidance or starts a turn when the session is idle. The
        agent restricts external-content turns to Ask before changes or Plan mode.
        """
        if not isinstance(source, str) or not source.strip() or _utf16_length(source) > 80:
            raise ValueError("source must contain 1 to 80 non-blank characters")
        if any(unicodedata.category(character) == "Cc" for character in source):
            raise ValueError("source must not contain control characters")
        if not isinstance(content, str) or not content:
            raise ValueError("content must contain 1 to 32,000 characters")
        if _utf16_length(content) > 32_000:
            raise ValueError("content must contain 1 to 32,000 characters")

        events: List[SessionEvent] = []

        def collect(event: SessionEvent) -> None:
            events.append(event)
            if on_event is not None:
                on_event(event)

        remove = self.add_listener(session_id, collect)
        try:
            result = self._request(
                "_orvlet/session/external_content",
                {"sessionId": session_id, "source": source, "content": content},
                timeout=timeout,
            )
        finally:
            remove()
        if not isinstance(result, dict) or result.get("delivery") not in ("started", "joined"):
            raise ProtocolError("The agent returned an invalid external-content result.")
        delivery = result["delivery"]
        raw_stop_reason = result.get("stopReason")
        if delivery == "started":
            if raw_stop_reason not in ("end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"):
                raise ProtocolError("The agent returned an invalid external-content stop reason.")
            stop_reason = raw_stop_reason
        else:
            stop_reason = None
        return ExternalContentResult(delivery=delivery, stop_reason=stop_reason, events=tuple(events))

    def stream(self, session_id: str, prompt: Union[str, Sequence[ContentBlock]]) -> "PromptStream":
        """Sends one prompt and iterates its events as they arrive; ``.result`` is set at the end."""
        return PromptStream(self, session_id, prompt)

    # -- incoming ---------------------------------------------------------------------------

    def _on_notification(self, method: str, params: Any) -> None:
        if method != "session/update" or not isinstance(params, dict):
            return
        event = parse_session_update(params)
        with self._listeners_lock:
            callbacks = list(self._listeners.get(event.session_id, []))
        for callback in callbacks:
            try:
                callback(event)
            except Exception as error:  # noqa: BLE001 - a callback never stops the turn
                self.callback_errors.append(error)

    def _on_request(self, method: str, params: Any, request_id: JsonRpcId) -> Any:
        if method != "session/request_permission":
            # The SDK offers no file system or terminal to the agent (specs/python-sdk.md).
            raise MethodNotFound(method)
        request = PermissionRequest.from_wire(params if isinstance(params, dict) else {})
        try:
            decision = self.approval_handler(request)
        except Exception as error:  # noqa: BLE001 - a failing handler is a deny
            self.callback_errors.append(error)
            return ApprovalDecision.cancel().to_wire()
        offered = {option.option_id for option in request.options}
        if not isinstance(decision, ApprovalDecision) or (decision.option_id is not None and decision.option_id not in offered):
            return ApprovalDecision.cancel().to_wire()
        return decision.to_wire()


class PromptStream:
    """Iterator over one turn's events. ``result`` holds the PromptResult once iteration ends."""

    _END = object()

    def __init__(self, client: OrvletClient, session_id: str, prompt: Union[str, Sequence[ContentBlock]]) -> None:
        self._queue: "queue.Queue[Any]" = queue.Queue()
        self.result: Optional[PromptResult] = None
        self._error: Optional[BaseException] = None

        def run() -> None:
            try:
                self.result = client.prompt(session_id, prompt, on_event=self._queue.put)
            except BaseException as error:  # noqa: BLE001 - re-raised by the iterator
                self._error = error
            finally:
                self._queue.put(self._END)

        self._thread = threading.Thread(target=run, name="orvlet-prompt", daemon=True)
        self._thread.start()

    def __iter__(self) -> Iterator[SessionEvent]:
        while True:
            item = self._queue.get()
            if item is self._END:
                break
            yield item
        self._thread.join()
        if self._error is not None:
            raise self._error
