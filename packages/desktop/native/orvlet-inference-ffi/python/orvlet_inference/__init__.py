# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.

"""Async Python binding for Orvlet's in-process native inference library, C ABI version 1.

See specs/orvlet-engine-ffi-v153-row1220.md. The native library owns inference and model memory
in this process; this module never starts a helper process, opens a network connection, downloads
models or runs returned tool calls. Cancelling the awaiting task cancels the native operation.
"""

from __future__ import annotations

import asyncio
import ctypes
import json
import math
import threading
import weakref
from pathlib import Path
from typing import Any, Callable, Literal, TypedDict

ABI_VERSION = 1


class Configuration(TypedDict, total=False):
    modelsDirectory: str
    homeDirectory: str
    stateDirectory: str
    idleUnloadSeconds: int
    promptReuse: bool


class Message(TypedDict):
    role: Literal["system", "user", "assistant"]
    content: str


class ToolDefinition(TypedDict, total=False):
    name: str
    description: str
    parametersJSON: str
    strict: bool


class ToolCall(TypedDict):
    id: str
    name: str
    arguments: str


class LogprobAlternative(TypedDict):
    token: str
    logprob: float


class TokenLogprob(TypedDict):
    token: str
    logprob: float
    top: list[LogprobAlternative]


class StreamDelta(TypedDict):
    kind: Literal["text", "reasoning"]
    delta: str


class Completion(TypedDict, total=False):
    text: str
    promptTokens: int
    outputTokens: int
    finishReason: str
    reasoning: str | None
    toolCalls: list[ToolCall]
    logprobs: list[TokenLogprob]


class InferenceError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


_Callback = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_uint64, ctypes.c_void_p)

# One trampoline per Engine, kept for the life of the process: a native thread may still be
# returning through it after the last callback, so it is never freed.
_TRAMPOLINES: list[Any] = []


def _decode(response: bytes) -> Any:
    try:
        envelope = json.loads(response.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise InferenceError("invalid_response", "The native inference library returned invalid JSON.") from error
    if not isinstance(envelope, dict) or not envelope.get("ok"):
        error = (envelope.get("error") if isinstance(envelope, dict) else None) or {}
        raise InferenceError(error.get("code", "inference_failed"), error.get("message", "The local inference request failed."))
    if "result" not in envelope or envelope["result"] is None:
        raise InferenceError("empty_result", "The native inference library returned no result.")
    return envelope["result"]


def _bind(library: ctypes.CDLL) -> None:
    library.orvlet_inference_abi_version.argtypes = []
    library.orvlet_inference_abi_version.restype = ctypes.c_uint32
    library.orvlet_inference_create.argtypes = [ctypes.c_uint32, ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p)]
    library.orvlet_inference_create.restype = ctypes.c_uint64
    library.orvlet_inference_models.argtypes = [ctypes.c_uint64, ctypes.c_int32, _Callback, ctypes.c_void_p]
    library.orvlet_inference_models.restype = ctypes.c_uint64
    library.orvlet_inference_load.argtypes = [ctypes.c_uint64, ctypes.c_char_p, _Callback, ctypes.c_void_p]
    library.orvlet_inference_load.restype = ctypes.c_uint64
    library.orvlet_inference_complete.argtypes = [ctypes.c_uint64, ctypes.c_char_p, _Callback, ctypes.c_void_p]
    library.orvlet_inference_complete.restype = ctypes.c_uint64
    if hasattr(library, "orvlet_inference_complete_stream"):
        library.orvlet_inference_complete_stream.argtypes = [
            ctypes.c_uint64,
            ctypes.c_char_p,
            _Callback,
            _Callback,
            ctypes.c_void_p,
        ]
        library.orvlet_inference_complete_stream.restype = ctypes.c_uint64
    library.orvlet_inference_unload.argtypes = [ctypes.c_uint64, _Callback, ctypes.c_void_p]
    library.orvlet_inference_unload.restype = ctypes.c_uint64
    library.orvlet_inference_cancel.argtypes = [ctypes.c_uint64, ctypes.c_uint64]
    library.orvlet_inference_cancel.restype = ctypes.c_int32
    library.orvlet_inference_close.argtypes = [ctypes.c_uint64, _Callback, ctypes.c_void_p]
    library.orvlet_inference_close.restype = ctypes.c_uint64
    library.orvlet_inference_live_handles.argtypes = []
    library.orvlet_inference_live_handles.restype = ctypes.c_uint64
    library.orvlet_inference_free_string.argtypes = [ctypes.c_void_p]
    library.orvlet_inference_free_string.restype = None


class Engine:
    """One in-process runtime whose calls share the same native model host and memory gate."""

    def __init__(self, library_path: str | Path, configuration: Configuration | None = None) -> None:
        path = str(library_path)
        if not Path(path).is_absolute():
            raise InferenceError("invalid_input", "library_path must be an absolute path to the Orvlet inference library.")
        self._handle = 0
        self._library = ctypes.CDLL(path)
        _bind(self._library)
        version = self._library.orvlet_inference_abi_version()
        if version != ABI_VERSION:
            raise InferenceError("abi_mismatch", f"The library implements inference ABI {version}; this binding needs ABI {ABI_VERSION}.")

        self._lock = threading.Lock()
        self._waiters: dict[int, tuple[asyncio.AbstractEventLoop, asyncio.Future[bytes]]] = {}
        self._early: dict[int, bytes] = {}
        self._stream_listeners: dict[int, tuple[asyncio.AbstractEventLoop, Callable[[StreamDelta], None]]] = {}
        self._early_deltas: dict[int, list[bytes]] = {}
        engine_ref = weakref.ref(self)
        library = self._library

        def trampoline(context: int | None, operation: int, response: int | None) -> None:
            engine = engine_ref()
            if engine is None:
                if response:
                    library.orvlet_inference_free_string(ctypes.c_void_p(response))
                return
            engine._on_native(context, operation, response)

        def delta_trampoline(context: int | None, operation: int, delta: int | None) -> None:
            engine = engine_ref()
            if engine is None:
                if delta:
                    library.orvlet_inference_free_string(ctypes.c_void_p(delta))
                return
            engine._on_native_delta(context, operation, delta)

        self._trampoline = _Callback(trampoline)
        self._delta_trampoline = _Callback(delta_trampoline)
        _TRAMPOLINES.append(self._trampoline)
        _TRAMPOLINES.append(self._delta_trampoline)
        self._close_task: asyncio.Task[None] | None = None
        self._closed = False

        config = {"idleUnloadSeconds": 900, "promptReuse": True, **(configuration or {})}
        encoded = json.dumps(config, separators=(",", ":")).encode("utf-8")
        error_out = ctypes.c_void_p()
        handle = self._library.orvlet_inference_create(ABI_VERSION, encoded, ctypes.byref(error_out))
        if not handle:
            payload = b""
            if error_out.value:
                payload = ctypes.string_at(error_out.value)
                self._library.orvlet_inference_free_string(error_out)
            if payload:
                _decode(payload)
            raise InferenceError("invalid_configuration", "The native inference runtime could not be created.")
        self._handle = handle

    def live_handles(self) -> int:
        """How many runtimes in this process have not finished closing."""
        return int(self._library.orvlet_inference_live_handles())

    async def models(self, refresh: bool = False) -> list[dict[str, Any]]:
        return await self._request(lambda callback: self._library.orvlet_inference_models(self._handle, 1 if refresh else 0, callback, None))

    async def load(self, model: str) -> None:
        encoded = model.encode("utf-8")
        await self._request(lambda callback: self._library.orvlet_inference_load(self._handle, encoded, callback, None))

    async def complete(
        self,
        model: str,
        messages: list[Message],
        *,
        max_tokens: int | None = None,
        temperature: float | None = None,
        top_p: float | None = None,
        stop: list[str] | None = None,
        seed: int | None = None,
        response_schema: str | dict[str, Any] | None = None,
        tools: list[ToolDefinition] | None = None,
        top_logprobs: int | None = None,
        on_delta: Callable[[StreamDelta], None] | None = None,
    ) -> Completion:
        request: dict[str, Any] = {"model": model, "messages": messages}
        if max_tokens is not None:
            if isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or max_tokens < 1:
                raise InferenceError("invalid_input", "max_tokens must be a positive integer.")
            request["maxTokens"] = max_tokens
        if temperature is not None:
            if isinstance(temperature, bool) or not isinstance(temperature, (int, float)) or not math.isfinite(temperature) or temperature < 0:
                raise InferenceError("invalid_input", "temperature must be a finite number >= 0.")
            request["temperature"] = temperature
        if top_p is not None:
            if isinstance(top_p, bool) or not isinstance(top_p, (int, float)) or not math.isfinite(top_p) or top_p <= 0 or top_p > 1:
                raise InferenceError("invalid_input", "top_p must be a finite number in (0, 1].")
            request["topP"] = top_p
        if stop is not None:
            if not isinstance(stop, list) or any(not isinstance(s, str) or len(s) == 0 for s in stop):
                raise InferenceError("invalid_input", "stop sequences must be non-empty strings.")
            request["stop"] = stop
        if seed is not None:
            if isinstance(seed, bool) or not isinstance(seed, int):
                raise InferenceError("invalid_input", "seed must be an integer.")
            request["seed"] = seed
        if response_schema is not None:
            if isinstance(response_schema, str):
                if not response_schema.strip():
                    raise InferenceError("invalid_input", "response_schema must be a non-empty JSON schema string or dict.")
                request["responseSchema"] = response_schema
            elif isinstance(response_schema, dict):
                try:
                    request["responseSchema"] = json.dumps(response_schema, separators=(",", ":"), allow_nan=False)
                except (TypeError, ValueError) as error:
                    raise InferenceError("invalid_input", "response_schema could not be encoded as JSON.") from error
            else:
                raise InferenceError("invalid_input", "response_schema must be a JSON string or dict.")
        if tools is not None:
            request["tools"] = tools
        if top_logprobs is not None:
            if isinstance(top_logprobs, bool) or not isinstance(top_logprobs, int) or top_logprobs < 0 or top_logprobs > 20:
                raise InferenceError("invalid_input", "top_logprobs must be an integer between 0 and 20.")
            request["topLogprobs"] = top_logprobs
        try:
            encoded = json.dumps(request, separators=(",", ":"), allow_nan=False).encode("utf-8")
        except (TypeError, ValueError) as error:
            raise InferenceError("invalid_input", "The completion request contains a value that cannot be encoded as JSON.") from error
        if on_delta is not None and hasattr(self._library, "orvlet_inference_complete_stream"):
            return await self._request(
                lambda callback: self._library.orvlet_inference_complete_stream(
                    self._handle, encoded, self._delta_trampoline, callback, None
                ),
                on_delta=on_delta,
            )
        return await self._request(lambda callback: self._library.orvlet_inference_complete(self._handle, encoded, callback, None))

    async def unload(self) -> None:
        await self._request(lambda callback: self._library.orvlet_inference_unload(self._handle, callback, None))

    async def close(self) -> None:
        """Cancels pending work, releases every model and the runtime; returns after the last callback."""
        if self._closed:
            return
        if self._close_task is None:
            self._close_task = asyncio.ensure_future(self._close())
        await asyncio.shield(self._close_task)

    async def _close(self) -> None:
        await self._request(lambda callback: self._library.orvlet_inference_close(self._handle, callback, None))
        self._closed = True

    def _on_native_delta(self, _context: int | None, operation: int, response: int | None) -> None:
        payload = ctypes.string_at(response) if response else b""
        if response:
            self._library.orvlet_inference_free_string(ctypes.c_void_p(response))
        with self._lock:
            listener = self._stream_listeners.get(operation)
            if listener is None:
                self._early_deltas.setdefault(operation, []).append(payload)
                return
        loop, on_delta = listener
        try:
            parsed = json.loads(payload.decode("utf-8"))
            loop.call_soon_threadsafe(on_delta, parsed)
        except (RuntimeError, UnicodeDecodeError, json.JSONDecodeError):
            pass

    def _on_native(self, _context: int | None, operation: int, response: int | None) -> None:
        payload = ctypes.string_at(response) if response else b""
        if response:
            self._library.orvlet_inference_free_string(ctypes.c_void_p(response))
        with self._lock:
            self._stream_listeners.pop(operation, None)
            waiter = self._waiters.pop(operation, None)
            if waiter is None:
                # Preserve any buffered `_early_deltas[operation]` until `_request` registers and drains them.
                self._early[operation] = payload
                return
            self._early_deltas.pop(operation, None)
        loop, future = waiter
        try:
            loop.call_soon_threadsafe(_settle, future, payload)
        except RuntimeError:
            pass  # The event loop is closed; nobody awaits this result any more.

    async def _request(
        self,
        schedule: Callable[[Any], int],
        *,
        on_delta: Callable[[StreamDelta], None] | None = None,
    ) -> Any:
        if not self._handle:
            raise InferenceError("closed", "This inference runtime is closed.")
        loop = asyncio.get_running_loop()
        future: asyncio.Future[bytes] = loop.create_future()
        with self._lock:
            # The native side never calls back inside `schedule`; a callback that arrives before the
            # waiter is registered is kept in `_early`.
            operation = schedule(self._trampoline)
            if operation == 0:
                raise InferenceError("closed", "The inference runtime refused the request because it is closed or closing.")
            early_deltas = self._early_deltas.pop(operation, ())
            if on_delta is not None:
                for early_delta in early_deltas:
                    try:
                        loop.call_soon(on_delta, json.loads(early_delta.decode("utf-8")))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        pass
                self._stream_listeners[operation] = (loop, on_delta)
            early = self._early.pop(operation, None)
            if early is None:
                self._waiters[operation] = (loop, future)
            else:
                self._stream_listeners.pop(operation, None)
                future.set_result(early)
        try:
            payload = await future
        except asyncio.CancelledError:
            with self._lock:
                self._stream_listeners.pop(operation, None)
                self._early_deltas.pop(operation, None)
            self._library.orvlet_inference_cancel(self._handle, operation)
            raise
        return _decode(payload)

    async def __aenter__(self) -> Engine:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.close()

    def __del__(self) -> None:
        # Not closed explicitly: shut the native runtime down without waiting for it.
        handle = getattr(self, "_handle", 0)
        if handle and not getattr(self, "_closed", True):
            try:
                self._library.orvlet_inference_close(handle, self._trampoline, None)
            except Exception:  # noqa: BLE001 - interpreter shutdown
                pass


def _settle(future: asyncio.Future[bytes], payload: bytes) -> None:
    if not future.done():
        future.set_result(payload)
