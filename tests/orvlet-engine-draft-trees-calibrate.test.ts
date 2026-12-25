// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The draft-tree Calibrate action's host path (specs/orvlet-engine-dynamic-draft-trees.md, "Calibration"):
// the operation and its receipt are validated, the settings operations route to the engine port and fail
// closed without one, and the Local models card's result line describes the measured table.
import assert from "node:assert/strict";
import test from "node:test";
import {
  describeOrvletEngineDraftTreeCalibration,
  orvletEngineDraftTreeCalibrationSchema,
} from "../packages/shared/src/orvlet-engine-runtime.ts";
import { hostOrvletEngineRequestSchema, orvletEngineOperationSchema } from "../packages/shared/src/orvlet-engine.ts";
import { createOrvletEngineSettingsOperations } from "../packages/services/src/model-provider/orvletEngineSettingsOperations.ts";
import type { OrvletEnginePort } from "../packages/services/src/model-provider/orvletEnginePort.ts";

// The table shape the release engine returned on an Apple M5 Max (rounded).
const receipt = {
  model: "orvlet/mlx-community--Qwen3-8B-4bit",
  table: {
    version: 1, chip: "Apple M5 Max", targetIdentity: "a".repeat(64), headIdentity: "orvlet/head|2044116968|1.0",
    contexts: [256, 2048], verifyWidths: [1, 2, 4, 8], verifyMilliseconds: [[10.8, 12.4, 18.3, 33.8], [11.6, 13.0, 18.3, 32.4]],
    draftWidths: [1, 2, 4, 8], draftMilliseconds: [[2.6, 2.3, 2.3, 2.3], [1.6, 1.5, 1.6, 1.8]],
    measuredAt: 1_792_540_000, engineVersion: "fixture",
  },
  savedPath: "/tmp/state/draft-tree-costs/key.json",
  seconds: 4.7,
};

test("the calibrate operation and its receipt are validated", () => {
  assert.equal(orvletEngineOperationSchema.parse("calibrateDraftTree"), "calibrateDraftTree");
  hostOrvletEngineRequestSchema.parse({ type: "orvlet-engine-request", requestId: crypto.randomUUID(),
    operation: "calibrateDraftTree", model: receipt.model });
  assert.deepEqual(orvletEngineDraftTreeCalibrationSchema.parse(receipt), receipt);
  assert.throws(() => orvletEngineDraftTreeCalibrationSchema.parse({ ...receipt, table: { ...receipt.table, contexts: [256] } }));
  assert.throws(() => orvletEngineDraftTreeCalibrationSchema.parse({ ...receipt,
    table: { ...receipt.table, verifyMilliseconds: [[-1], [1]] } }));
  const line = describeOrvletEngineDraftTreeCalibration(receipt);
  assert.match(line, /Apple M5 Max in 4\.7 s: one target pass 10\.8 ms, 8 tokens 33\.8 ms/);
  assert.match(line, /seeded and sampled requests keep the chain/);
});

test("settings operations route Calibrate to the engine port and fail closed without one", async () => {
  const calls: string[] = [];
  const port = {
    calibrateDraftTree: async (model: string) => { calls.push(model); return { state: { process: "running", generation: 1 }, receipt }; },
  } as unknown as OrvletEnginePort;
  const view = await createOrvletEngineSettingsOperations(port).calibrateOrvletEngineDraftTree(receipt.model);
  assert.deepEqual(calls, [receipt.model]);
  assert.equal(view.receipt.seconds, 4.7);
  await assert.rejects(() => createOrvletEngineSettingsOperations(undefined).calibrateOrvletEngineDraftTree("m"), /Orvlet desktop app/);
  await assert.rejects(() => createOrvletEngineSettingsOperations({} as OrvletEnginePort).calibrateOrvletEngineDraftTree("m"));
});
