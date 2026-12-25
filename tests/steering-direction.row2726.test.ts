// Run with: pnpm exec tsx --test tests/steering-direction.row2726.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { applySteering, computeSteeringDirection, passRateChange, steeringFileJson } from "../packages/shared/src/steering-direction.ts";

test("the direction separates elite from generic activations and moves a generic state toward elite", () => {
  const elite = [[2, 0.1, 0], [2.2, -0.1, 0.1], [1.9, 0, -0.1]];
  const generic = [[0, 0.1, 0], [0.1, -0.1, 0.1], [-0.1, 0, -0.1]];
  const direction = computeSteeringDirection(7, elite, generic);
  assert.ok(direction.separation > 5);
  const moved = applySteering([0, 0, 0], direction, 1);
  assert.ok(moved[0]! > 1.9 && moved[0]! < 2.2);
  assert.throws(() => computeSteeringDirection(1, elite, elite), /do not differ/u);
  assert.throws(() => computeSteeringDirection(1, [[1]], generic), /at least two/u);
});

test("the Flint steering file is version 1 with one add direction and the pass-rate change is a difference", () => {
  const direction = computeSteeringDirection(3, [[1, 0], [1, 0]], [[0, 0], [0, 0]]);
  const file = JSON.parse(steeringFileJson(direction, 2)) as { version: number; directions: Array<{ layer: number; mode: string; scale: number; vector: number[] }> };
  assert.deepEqual([file.version, file.directions[0]!.layer, file.directions[0]!.mode, file.directions[0]!.scale], [1, 3, "add", 2]);
  assert.deepEqual(passRateChange({ passed: 1, total: 4 }, { passed: 3, total: 4 }), { baseline: 0.25, steered: 0.75, delta: 0.5 });
});
