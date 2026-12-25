// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import {
  hostOrvletEngineResultSchema,
  orvletEngineStatusEventSchema,
  orvletEngineStatusSchema,
} from "../packages/shared/src/orvlet-engine.ts";

function status(observation?: unknown) {
  return {
    state: "ready",
    model: {
      id: "local-model",
      name: "Local model",
      format: "mlx",
      contextTokens: 4096,
      weightsBytes: 1,
      loadedAt: 1,
      loadSeconds: 0,
      supportsTools: false,
      kvBits: 16,
      ...(observation === undefined ? {} : { observedKVPrecision: observation }),
    },
    memory: {
      budgetBytes: 1,
      availableBytes: 1,
      reservedBytes: 0,
      mlxActiveBytes: 0,
      mlxCacheBytes: 0,
      mlxPeakBytes: 0,
      physicalBytes: 1,
    },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    requestsServed: 1,
    requestsWaiting: 0,
    promptReuse: false,
    retainedPromptTokens: 0,
    lastReusedPromptTokens: 0,
    idleUnloadSeconds: 0,
  };
}

const observed = {
  scope: "completed_serial_mlx_full_attention",
  outputTokens: 128,
  layers: [
    { index: 0, keyDType: "bfloat16", valueDType: "float16", offset: 1024 },
    { index: 1, keyDType: "float32", valueDType: "bfloat16", offset: 1024 },
  ],
};

test("legacy and unsupported status does not infer precision from requested kvBits", () => {
  assert.equal(orvletEngineStatusSchema.parse(status()).model?.observedKVPrecision, undefined);
  assert.equal(orvletEngineStatusSchema.parse(status(null)).model?.observedKVPrecision, null);
});

test("engine status and the Host reply preserve each actual K/V dtype", () => {
  const event = orvletEngineStatusEventSchema.parse({
    type: "event", event: "status", status: status(observed),
  });
  assert.deepEqual(event.status.model?.observedKVPrecision, observed);
  const reply = hostOrvletEngineResultSchema.parse({
    type: "orvlet-engine-result",
    requestId: "00000000-0000-4000-8000-000000000001",
    ok: true,
    state: { process: "running", generation: 1, status: event.status },
  });
  assert.deepEqual(reply.state?.status?.model?.observedKVPrecision, observed);
});

test("malformed observations are rejected at both status and Host boundaries", () => {
  const invalid = [
    { ...observed, scope: "requested_kv_bits" },
    { ...observed, outputTokens: 0 },
    { ...observed, outputTokens: 1.5 },
    { ...observed, layers: [] },
    { ...observed, layers: [{ ...observed.layers[0], keyDType: "uint32" }] },
    { ...observed, layers: [{ ...observed.layers[0], valueDType: "uint8" }] },
    { ...observed, layers: [{ ...observed.layers[0], offset: 0 }] },
    { ...observed, layers: [{ ...observed.layers[0], offset: 0.5 }] },
    { ...observed, layers: [{ ...observed.layers[0], index: 1 }] },
    { ...observed, layers: [observed.layers[0], { ...observed.layers[1], index: 0 }] },
  ];
  for (const observation of invalid) {
    const rawStatus = status(observation);
    assert.equal(orvletEngineStatusSchema.safeParse(rawStatus).success, false);
    assert.equal(hostOrvletEngineResultSchema.safeParse({
      type: "orvlet-engine-result",
      requestId: "00000000-0000-4000-8000-000000000001",
      ok: true,
      state: { process: "running", generation: 1, status: rawStatus },
    }).success, false);
  }
});

test("the status boundary caps the observed layer count", () => {
  const layers = Array.from({ length: 4096 }, (_, index) => ({ ...observed.layers[0], index }));
  assert.equal(orvletEngineStatusSchema.safeParse(status({ ...observed, layers })).success, true);
  layers.push({ ...observed.layers[0], index: 4096 });
  assert.equal(orvletEngineStatusSchema.safeParse(status({ ...observed, layers })).success, false);
});
