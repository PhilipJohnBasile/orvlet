# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.

"""Python binding tests. The live test runs only when ORVLET_INFERENCE_LIBRARY names the built
libOrvletInferenceFFI.dylib (with mlx.metallib beside it) and ORVLET_ENGINE_TEST_MODEL_HOME names a
home whose Hugging Face cache holds mlx-community/Qwen3-0.6B-4bit."""

import asyncio
import ctypes
import json
import os
import threading
import time
import unittest
from typing import Any

from orvlet_inference import ABI_VERSION, Engine, InferenceError, _decode


class ResponseEnvelopeTests(unittest.TestCase):
    def test_relative_library_path_is_refused_before_loading(self) -> None:
        with self.assertRaises(InferenceError) as context:
            Engine("relative/libOrvletInferenceFFI.dylib")
        self.assertEqual(context.exception.code, "invalid_input")

    def test_success_returns_typed_payload(self) -> None:
        result = _decode(json.dumps({"ok": True, "result": [{"id": "orvlet/tiny"}], "error": None}).encode())
        self.assertEqual(result, [{"id": "orvlet/tiny"}])

    def test_native_error_code_and_message_survive_binding(self) -> None:
        with self.assertRaises(InferenceError) as context:
            _decode(b'{"ok":false,"result":null,"error":{"code":"model_not_found","message":"No local model was found."}}')
        self.assertEqual(context.exception.code, "model_not_found")
        self.assertEqual(str(context.exception), "No local model was found.")

    def test_invalid_native_json_is_a_stable_error(self) -> None:
        with self.assertRaises(InferenceError) as context:
            _decode(b"not-json")
        self.assertEqual(context.exception.code, "invalid_response")


class FakeLibrary:
    def __init__(self) -> None:
        self.cancelled: list[tuple[int, int]] = []
        self.freed = 0
        self.complete_requests: list[tuple[str, bytes]] = []

    def orvlet_inference_complete(self, _handle: int, request: bytes, _callback: object, _context: object) -> int:
        self.complete_requests.append(("complete", request))
        return 21

    def orvlet_inference_complete_stream(
        self, _handle: int, request: bytes, _delta_callback: object, _callback: object, _context: object
    ) -> int:
        self.complete_requests.append(("complete_stream", request))
        return 22

    def orvlet_inference_cancel(self, handle: int, operation: int) -> int:
        self.cancelled.append((handle, operation))
        return 1

    def orvlet_inference_free_string(self, _pointer: ctypes.c_void_p) -> None:
        self.freed += 1


def fake_engine() -> tuple[Engine, FakeLibrary]:
    engine = Engine.__new__(Engine)
    library = FakeLibrary()
    engine._library = library
    engine._handle = 41
    engine._lock = threading.Lock()
    engine._waiters = {}
    engine._early = {}
    engine._stream_listeners = {}
    engine._early_deltas = {}
    engine._trampoline = object()
    engine._delta_trampoline = object()
    engine._close_task = None
    engine._closed = True  # keep __del__ quiet
    return engine, library


def native_response(engine: Engine, operation: int, payload: bytes) -> None:
    buffer = ctypes.create_string_buffer(payload)
    engine._on_native(None, operation, ctypes.addressof(buffer))


def native_delta(engine: Engine, operation: int, payload: bytes) -> None:
    buffer = ctypes.create_string_buffer(payload)
    engine._on_native_delta(None, operation, ctypes.addressof(buffer))


class CallbackRoutingTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_callback_from_another_thread_settles_its_own_operation(self) -> None:
        engine, library = fake_engine()
        request = asyncio.create_task(engine._request(lambda _callback: 7))
        await asyncio.sleep(0)
        thread = threading.Thread(target=native_response, args=(engine, 7, b'{"ok":true,"result":[1,2],"error":null}'))
        thread.start()
        thread.join()
        self.assertEqual(await request, [1, 2])
        self.assertEqual(library.freed, 1)
        self.assertFalse(engine._waiters)

    async def test_a_callback_that_arrives_before_the_waiter_is_kept(self) -> None:
        engine, _ = fake_engine()

        def schedule(_callback: object) -> int:
            # The callback races ahead of the waiter registration on another thread.
            thread = threading.Thread(target=native_response, args=(engine, 9, b'{"ok":true,"result":true,"error":null}'))
            thread.start()
            time.sleep(0.05)
            return 9

        self.assertTrue(await engine._request(schedule))
        self.assertFalse(engine._early)

    async def test_streaming_deltas_deliver_in_order_before_completion(self) -> None:
        engine, library = fake_engine()
        deltas: list[dict[str, object]] = []
        request = asyncio.create_task(engine._request(lambda _callback: 13, on_delta=deltas.append))
        await asyncio.sleep(0)

        def emit() -> None:
            native_delta(engine, 13, b'{"kind":"text","delta":"Hel"}')
            native_delta(engine, 13, b'{"kind":"text","delta":"lo"}')
            native_response(engine, 13, b'{"ok":true,"result":{"text":"Hello","outputTokens":2},"error":null}')

        thread = threading.Thread(target=emit)
        thread.start()
        thread.join()
        result = await request
        await asyncio.sleep(0)
        self.assertEqual(result["text"], "Hello")
        self.assertEqual(deltas, [{"kind": "text", "delta": "Hel"}, {"kind": "text", "delta": "lo"}])
        self.assertEqual(library.freed, 3)
        self.assertFalse(engine._stream_listeners)
        self.assertFalse(engine._early_deltas)

    async def test_early_deltas_survive_early_completion_race(self) -> None:
        engine, _ = fake_engine()
        deltas: list[dict[str, object]] = []
        # Native delta + completion arrive before `_request` registers its waiter/listener.
        native_delta(engine, 15, b'{"kind":"text","delta":"fast"}')
        native_response(engine, 15, b'{"ok":true,"result":{"text":"fast"},"error":null}')

        result = await engine._request(lambda _callback: 15, on_delta=deltas.append)
        await asyncio.sleep(0)
        self.assertEqual(result, {"text": "fast"})
        self.assertEqual(deltas, [{"kind": "text", "delta": "fast"}])
        self.assertFalse(engine._early_deltas)
        self.assertFalse(engine._early)

    async def test_complete_encodes_all_options_and_routes_streaming(self) -> None:
        engine, library = fake_engine()
        deltas: list[dict[str, object]] = []
        task = asyncio.create_task(
            engine.complete(
                "orvlet/test",
                [{"role": "user", "content": "hi"}],
                max_tokens=32,
                temperature=0.2,
                top_p=0.9,
                stop=["END"],
                seed=7,
                response_schema={"type": "object"},
                tools=[{"name": "ping", "description": "pong", "parametersJSON": '{"type":"object"}', "strict": True}],
                top_logprobs=3,
                on_delta=deltas.append,
            )
        )
        await asyncio.sleep(0)
        self.assertEqual(len(library.complete_requests), 1)
        kind, raw = library.complete_requests[0]
        self.assertEqual(kind, "complete_stream")
        payload = json.loads(raw.decode("utf-8"))
        self.assertEqual(payload["topP"], 0.9)
        self.assertEqual(payload["stop"], ["END"])
        self.assertEqual(payload["seed"], 7)
        self.assertEqual(payload["responseSchema"], '{"type":"object"}')
        self.assertEqual(payload["tools"][0]["name"], "ping")
        self.assertEqual(payload["tools"][0]["parametersJSON"], '{"type":"object"}')
        self.assertEqual(payload["topLogprobs"], 3)
        native_delta(engine, 22, b'{"kind":"text","delta":"ok"}')
        native_response(engine, 22, b'{"ok":true,"result":{"text":"ok","outputTokens":1},"error":null}')
        result = await task
        await asyncio.sleep(0)
        self.assertEqual(result["text"], "ok")
        self.assertEqual(deltas, [{"kind": "text", "delta": "ok"}])

    async def test_cancelling_the_task_cancels_the_native_operation(self) -> None:
        engine, library = fake_engine()
        request = asyncio.create_task(engine._request(lambda _callback: 11))
        await asyncio.sleep(0)
        request.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await request
        self.assertEqual(library.cancelled, [(41, 11)])
        # The native callback still arrives once and is absorbed.
        native_response(engine, 11, b'{"ok":false,"result":null,"error":{"code":"cancelled","message":"x"}}')
        await asyncio.sleep(0)
        self.assertFalse(engine._waiters)

    async def test_a_refused_operation_raises_closed(self) -> None:
        engine, _ = fake_engine()
        with self.assertRaises(InferenceError) as context:
            await engine._request(lambda _callback: 0)
        self.assertEqual(context.exception.code, "closed")

    async def test_complete_validates_options_before_crossing_ffi(self) -> None:
        engine, _ = fake_engine()
        msg = [{"role": "user", "content": "hi"}]
        bad_cases = [
            {"max_tokens": 0},
            {"temperature": -0.1},
            {"temperature": float("nan")},
            {"top_p": 0.0},
            {"top_p": 1.5},
            {"top_logprobs": 21},
            {"top_logprobs": -1},
            {"stop": [""]},
            {"response_schema": "   "},
        ]
        for kwargs in bad_cases:
            with self.assertRaises(InferenceError) as context:
                await engine.complete("m", msg, **kwargs)
            self.assertEqual(context.exception.code, "invalid_input", f"failed for {kwargs}")


@unittest.skipUnless(
    os.environ.get("ORVLET_INFERENCE_LIBRARY")
    and (os.environ.get("ORVLET_ENGINE_TEST_MODEL_HOME") or os.environ.get("ORVLET_ENGINE_TEST_MODELS_DIR")),
    "set ORVLET_INFERENCE_LIBRARY and ORVLET_ENGINE_TEST_MODEL_HOME or ORVLET_ENGINE_TEST_MODELS_DIR",
)
class LiveModelTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_model_loads_completes_cancels_and_closes(self) -> None:
        library = os.environ["ORVLET_INFERENCE_LIBRARY"]
        config: dict[str, Any] = {"idleUnloadSeconds": 0, "promptReuse": False}
        if os.environ.get("ORVLET_ENGINE_TEST_MODELS_DIR"):
            config["modelsDirectory"] = os.environ["ORVLET_ENGINE_TEST_MODELS_DIR"]
        else:
            config["homeDirectory"] = os.environ["ORVLET_ENGINE_TEST_MODEL_HOME"]
        engine = Engine(library, config)
        self.assertEqual(ABI_VERSION, 1)
        models = await engine.models(refresh=True)
        model = next(entry["id"] for entry in models if "Qwen3-0.6B" in entry["id"])
        await engine.load(model)

        deltas: list[dict[str, Any]] = []
        quick = [{"role": "user", "content": "Reply with the single word: ready"}]
        answer = await engine.complete(model, quick, max_tokens=16, temperature=0, top_logprobs=2, on_delta=deltas.append)
        self.assertTrue(answer["text"])
        self.assertTrue(1 <= answer["outputTokens"] <= 16)
        self.assertGreater(answer["promptTokens"], 0)
        self.assertTrue(deltas)
        self.assertTrue(answer.get("logprobs"))

        slow = [{"role": "user", "content": "Count from 1 to 3000, one number per line."}]
        started = time.monotonic()
        with self.assertRaises(asyncio.TimeoutError):
            await asyncio.wait_for(engine.complete(model, slow, max_tokens=6000, temperature=0), timeout=0.15)
        follow_up = await engine.complete(model, quick, max_tokens=16, temperature=0)
        self.assertTrue(follow_up["text"])
        self.assertLess(time.monotonic() - started, 10, "cancellation did not stop the generation")

        await engine.unload()
        await engine.close()
        self.assertEqual(engine.live_handles(), 0)
        with self.assertRaises(InferenceError) as context:
            await engine.models()
        self.assertEqual(context.exception.code, "closed")
        print(f"python binding: {answer['text']!r} ({len(deltas)} deltas), cancel and close in {time.monotonic() - started:.2f} s")

    async def test_abi_mismatch_is_refused(self) -> None:
        library = ctypes.CDLL(os.environ["ORVLET_INFERENCE_LIBRARY"])
        library.orvlet_inference_create.argtypes = [ctypes.c_uint32, ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p)]
        library.orvlet_inference_create.restype = ctypes.c_uint64
        library.orvlet_inference_free_string.argtypes = [ctypes.c_void_p]
        error = ctypes.c_void_p()
        handle = library.orvlet_inference_create(ABI_VERSION + 1, b"{}", ctypes.byref(error))
        self.assertEqual(handle, 0)
        self.assertIn(b'"abi_mismatch"', ctypes.string_at(error.value))
        library.orvlet_inference_free_string(error)


if __name__ == "__main__":
    unittest.main()
