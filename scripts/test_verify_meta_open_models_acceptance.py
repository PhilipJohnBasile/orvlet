#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Offline unit tests for the Meta open-model qualification harness (no engine, no model).

Run: python3 scripts/test_verify_meta_open_models_acceptance.py
Spec: specs/meta-open-models.md ("Qualification").
"""

import http.client
import http.server
import importlib.util
import json
from pathlib import Path
import struct
import threading
import types
import unittest
import zlib

HARNESS = Path(__file__).with_name("verify-meta-open-models-acceptance.py")
_spec = importlib.util.spec_from_file_location("meta_acceptance", HARNESS)
harness = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(harness)


def decode_png(data):
    """Width, height and the first pixel of an 8-bit RGB PNG written by harness.png."""
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    position, chunks = 8, {}
    while position < len(data):
        length = struct.unpack(">I", data[position:position + 4])[0]
        kind = data[position + 4:position + 8]
        chunks.setdefault(kind, b"")
        chunks[kind] += data[position + 8:position + 8 + length]
        position += 12 + length
    width, height = struct.unpack(">II", chunks[b"IHDR"][:8])
    raw = zlib.decompress(chunks[b"IDAT"])
    stride = 1 + width * 3
    return width, height, tuple(raw[1:4]), tuple(raw[stride - 3:stride])


class FixtureTests(unittest.TestCase):
    def test_png_solid_and_split(self):
        width, height, first, last = decode_png(harness.png((220, 20, 20)))
        self.assertEqual((width, height, first, last), (448, 448, (220, 20, 20), (220, 20, 20)))
        _, _, left, right = decode_png(harness.png((30, 180, 40), (240, 220, 20), width=96, height=8))
        self.assertEqual((left, right), ((30, 180, 40), (240, 220, 20)))

    def test_haystack_holds_the_needle_once_in_its_middle(self):
        text = harness.haystack(3000, "NEEDLE-42")
        self.assertEqual(text.count("NEEDLE-42"), 1)
        self.assertTrue(0.4 < text.index("NEEDLE-42") / len(text) < 0.7)

    def test_every_model_names_a_pinned_source_and_a_known_family(self):
        for key, spec in harness.MODELS.items():
            self.assertRegex(spec["source"], r"^[\w.-]+/[\w.-]+@[0-9a-f]{40}$", key)
            self.assertIn(spec["family"], {"onyx", "llama3", "llama4", "guard"}, key)
            if spec["family"] != "guard":
                self.assertIn(spec["family"], harness.PARITY_PROMPTS)
            self.assertIn(spec["family"], harness.TEMPLATE_MARKERS)

    def test_parity_prompts_carry_no_beginning_of_sequence_token(self):
        for prompt in harness.PARITY_PROMPTS.values():
            self.assertNotIn("<|begin_of_text|>", prompt)


class ProxyTests(unittest.TestCase):
    def test_proxy_adds_the_bearer_token_maps_the_model_and_streams(self):
        seen = {}

        class Upstream(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_POST(self):
                seen["authorization"] = self.headers.get("Authorization")
                seen["body"] = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                payload = b"data: {\"ok\":true}\n\n"
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        proxy = harness.TokenProxy(upstream.server_address[1], "secret-token", {"engine-model": "orvlet/real-id"})
        try:
            connection = http.client.HTTPConnection("127.0.0.1", proxy.port, timeout=10)
            connection.request("POST", "/v1/chat/completions", body=json.dumps({"model": "engine-model", "stream": True,
                               "messages": [{"role": "user", "content": "hi"}], "max_tokens": 9}),
                               headers={"Content-Type": "application/json"})
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual(response.read(), b"data: {\"ok\":true}\n\n")
        finally:
            proxy.close()
            upstream.shutdown()
            upstream.server_close()
        self.assertEqual(seen["authorization"], "Bearer secret-token")
        self.assertEqual(seen["body"]["model"], "orvlet/real-id")
        self.assertEqual(proxy.requests[0]["controls"], {"max_tokens": 9})
        self.assertNotIn("secret-token", json.dumps(proxy.requests))


if __name__ == "__main__":
    unittest.main()
