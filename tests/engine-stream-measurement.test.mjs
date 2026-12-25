// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { measureEngineStream } from "../scripts/lib/engine-stream-measurement.mjs";
const event = (delta) => `data: ${JSON.stringify(delta)}\n\n`;
function response(text) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); } }));
}
test("split UTF8/SSE and usage-only events retain actual token denominator", async () => {
  const text = event({ choices: [{ delta: { content: "Grüß" } }] }) + event({ choices: [{ delta: { content: "e" } }] }) + event({ usage: { completion_tokens: 9 } }) + 'data: [DONE]\n\n';
  const times = [100, 100, 1100];
  const result = await measureEngineStream(response(text), () => times.shift());
  assert.equal(result.text, "Grüße");
  assert.equal(result.decodeTokensPerSecond, 8);
});
test("missing usage refuses rather than treating chunks as tokens", async () => {
  await assert.rejects(measureEngineStream(response(event({ choices: [{ delta: { content: "hello" } }] }))), /Missing emitted/);
});
