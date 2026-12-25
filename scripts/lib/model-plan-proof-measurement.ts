// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Server phase clock and actual usage, independent of buffered visible-output delivery. */
export function modelPlanDecodeMeasurement(events: readonly unknown[], outputTokens: number, requestSeconds: number) {
  assert.ok(Number.isSafeInteger(outputTokens) && outputTokens > 0 && outputTokens <= 1_048_576);
  assert.ok(Number.isFinite(requestSeconds) && requestSeconds > 0);
  const event = events.findLast(value => object(value) && object(value.timings));
  assert.ok(object(event) && object(event.timings), "No server phase timing was returned");
  const milliseconds = event.timings.predicted_ms;
  assert.equal(event.timings.predicted_n, outputTokens, "Server timing and usage counts differ");
  assert.ok(typeof milliseconds === "number" && Number.isFinite(milliseconds) && milliseconds > 0 && milliseconds <= requestSeconds * 1000 + 20);
  const tokensPerSecond = outputTokens * 1000 / milliseconds;
  assert.ok(Number.isFinite(tokensPerSecond) && tokensPerSecond > 0);
  return { basis: "server-prefill-complete-to-last-output" as const, tokens: outputTokens, milliseconds, tokensPerSecond };
}
