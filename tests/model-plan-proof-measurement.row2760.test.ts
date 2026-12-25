// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelPlanDecodeMeasurement } from "../scripts/lib/model-plan-proof-measurement.ts";

test("server phase rate ignores an inflated delivery-rate field", () => {
  const point = modelPlanDecodeMeasurement([{ timings: { predicted_n: 56, predicted_ms: 154.886667, predicted_per_second: 175159.2 } }], 56, 0.403182875);
  assert.ok(Math.abs(point.tokensPerSecond - 361.554684368) < 0.000001);
  assert.equal(point.basis, "server-prefill-complete-to-last-output");
});
test("missing, mismatched, nonfinite and impossible phase measurements refuse", () => {
  assert.throws(() => modelPlanDecodeMeasurement([], 12, 1));
  assert.throws(() => modelPlanDecodeMeasurement([{ timings: { predicted_n: 11, predicted_ms: 10 } }], 12, 1));
  for (const ms of [0, -1, NaN, Infinity, 2000]) assert.throws(() => modelPlanDecodeMeasurement([{ timings: { predicted_n: 12, predicted_ms: ms } }], 12, 1));
  assert.throws(() => modelPlanDecodeMeasurement([{ timings: { predicted_n: 0, predicted_ms: 10 } }], 0, 1));
});
