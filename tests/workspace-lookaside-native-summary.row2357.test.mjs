// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { readLookasideNativeSummary } from "./fixtures/row2357/native-source-summary.mjs";

test("receipt reads real round/state witnesses, including head-only rounds", () => {
  const receipt = readLookasideNativeSummary("[orvlet-engine] mtp source: verificationRounds 25; promptLookup proposed 16, accepted 15, suppliedRounds 2, isActive true; lookaside proposed 8, accepted 0, suppliedRounds 1, isActive false\n");
  assert.equal(receipt.verificationRounds, 25);
  assert.equal(receipt.disabledWitness, true);
  assert.deepEqual(receipt.counters.map((source) => [source.source, source.suppliedRounds, source.isActive]), [["promptLookup", 2, true], ["lookaside", 1, false]]);
});
test("legacy counts or a low ratio cannot manufacture a shutdown or rounds witness", () => {
  const receipt = readLookasideNativeSummary("[orvlet-engine] mtp source: promptLookup proposed 16, accepted 15; lookaside proposed 8, accepted 0\n");
  assert.equal(receipt.verificationRounds, undefined); assert.equal(receipt.disabledWitness, false);
  const active = readLookasideNativeSummary("[orvlet-engine] mtp source: verificationRounds 10; lookaside proposed 20, accepted 0, suppliedRounds 5, isActive true\n");
  assert.equal(active.disabledWitness, false);
});
