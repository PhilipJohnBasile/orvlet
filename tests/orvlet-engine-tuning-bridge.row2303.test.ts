// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 2303 and 2304: the tuning request and result shapes, and the real Host bridge path for them.
import assert from "node:assert/strict";
import test from "node:test";
import {
  describeTuningKnobs,
  orvletEngineTuningProgressSchema,
  orvletEngineTuningRequestSchema,
  orvletEngineTuningViewSchema,
} from "../packages/shared/src/orvlet-engine-tuning.js";
import { hostOrvletEngineRequestSchema, hostOrvletEngineResultSchema } from "../packages/shared/src/orvlet-engine.js";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.js";

const measurement = { shortPrefillTokensPerSecond: 4000, shortDecodeTokensPerSecond: 80, longPrefillTokensPerSecond: 2500, longDecodeTokensPerSecond: 50, tokens: [[1, 2], [3, 4]] };
const profile = {
  key: { modelIdentity: "a".repeat(64), chip: "Apple M5 Max", engineVersion: "0.1.0" },
  goal: "fastest", chosen: { prefillChunk: 512 }, baseline: measurement, result: measurement,
  candidates: [{ knobs: {}, status: "baseline", measurement }, { knobs: { kvPrecision: "int4" }, status: "rejected", reason: "greedy tokens differ from the default setting" }],
  createdAt: "2026-10-26T00:00:00Z",
};

test("requests are bounded and strict", () => {
  assert.equal(orvletEngineTuningRequestSchema.safeParse({ action: "start", model: "m", goal: "balanced" }).success, true);
  assert.equal(orvletEngineTuningRequestSchema.safeParse({ action: "start", goal: "fastest-ish" }).success, false);
  assert.equal(orvletEngineTuningRequestSchema.safeParse({ action: "delete" }).success, false);
  assert.equal(orvletEngineTuningRequestSchema.safeParse({ action: "status", extra: 1 }).success, false);
});

test("the Engine's progress and a sampling report parse, nulls from the Engine included", () => {
  const progress = orvletEngineTuningProgressSchema.parse({ phase: "done", index: 7, total: 7, current: null, candidates: profile.candidates, profile });
  assert.equal(progress.profile?.chosen.prefillChunk, 512);
  const view = orvletEngineTuningViewSchema.parse({ sampling: [{ name: "top_p", value: 0.95, source: "model card" }, { name: "max_tokens", value: null, source: "default" }] });
  assert.equal(view.sampling?.[0]?.source, "model card");
  assert.equal(orvletEngineTuningViewSchema.safeParse({ sampling: [{ name: "top_p", value: 1, source: "guess" }] }).success, false);
  assert.equal(describeTuningKnobs({ prefillChunk: 512, kvPrecision: "int8" }), "prefill chunk 512, KV cache int8");
  assert.equal(describeTuningKnobs({}), "default settings");
});

test("the Host bridge carries each tuning action and returns the Engine's view", async () => {
  const sent: string[] = [];
  const bridge = createOrvletEngineMainBridge({ postToMain(message) {
    const request = hostOrvletEngineRequestSchema.parse(message);
    sent.push(`${request.operation}:${request.tuning?.action}:${request.tuning?.model ?? ""}:${request.tuning?.goal ?? ""}`);
    const tuning = request.tuning?.action === "revert" ? { reverted: true }
      : request.tuning?.action === "cancel" ? { cancelled: true }
        : request.tuning?.action === "sampling" ? { sampling: [{ name: "temperature", value: 0.6, source: "model card" }] }
          : { progress: { phase: "running", index: 1, total: 7, current: "KV int8", candidates: [] } };
    queueMicrotask(() => bridge.handleResult(hostOrvletEngineResultSchema.parse({ type: "orvlet-engine-result", requestId: message.requestId, ok: true, tuning })));
  } });
  assert.equal((await bridge.tuning!({ action: "start", model: "m", goal: "fastest" })).progress?.phase, "running");
  assert.equal((await bridge.tuning!({ action: "status" })).progress?.index, 1);
  assert.equal((await bridge.tuning!({ action: "cancel" })).cancelled, true);
  assert.equal((await bridge.tuning!({ action: "revert", model: "m" })).reverted, true);
  assert.equal((await bridge.tuning!({ action: "sampling", model: "m" })).sampling?.[0]?.value, 0.6);
  assert.deepEqual(sent, ["tuning:start:m:fastest", "tuning:status::", "tuning:cancel::", "tuning:revert:m:", "tuning:sampling:m:"]);
  bridge.dispose();
});
