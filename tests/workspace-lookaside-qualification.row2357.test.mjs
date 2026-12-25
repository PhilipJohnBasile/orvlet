// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { productionLookasideQualification } from "./fixtures/row2357/production-qualification.mjs";
test("passing visible parity/performance/source checks cannot qualify raw emitted-token identity", () => {
  const receipt = productionLookasideQualification({ smoke: false, failures: [] });
  assert.equal(receipt.runtimeChecksPassed, true);
  assert.equal(receipt.rawTokenIdentityVerified, false);
  assert.equal(receipt.qualified, false);
  assert.match(receipt.failures[0], /emitted-token identity witness absent/u);
});
test("smoke and failed runtime evidence retain their separate scope", () => {
  assert.equal(productionLookasideQualification({ smoke: true, failures: [] }).runtimeChecksPassed, false);
  const receipt = productionLookasideQualification({ smoke: false, failures: ["actual shutdown absent"] });
  assert.equal(receipt.runtimeChecksPassed, false);
  assert.ok(receipt.failures.includes("actual shutdown absent"));
});

test("all five exact native fingerprint pairs satisfy the retained emitted-token criterion", () => {
  const labels = ["copy-1-plain", "copy-1-lookaside", "copy-2-plain", "copy-2-lookaside", "copy-3-plain", "copy-3-lookaside", "chat-plain", "chat-lookaside", "low-chat-plain", "low-acceptance"];
  const rows = labels.map((label, index) => ({ label, usage: { outputTokens: 80 }, providerRequestId: `request-${index}`,
    emittedTokenReceipt: { version: 1, algorithm: "sha256-int32le", output_tokens: 80, request_id: `request-${index}`, available: true, route: index % 2 === 0 ? "serial" : "mtp", token_count: 80, sha256: "a".repeat(64) } }));
  assert.equal(productionLookasideQualification({ smoke: false, failures: [], rows }).qualified, true);
  const different = structuredClone(rows); different[3].emittedTokenReceipt.sha256 = "b".repeat(64);
  assert.equal(productionLookasideQualification({ smoke: false, failures: [], rows: different }).rawTokenIdentityVerified, false);
  const replayed = structuredClone(rows); replayed[2].providerRequestId = replayed[0].providerRequestId;
  replayed[2].emittedTokenReceipt.request_id = replayed[0].providerRequestId;
  assert.equal(productionLookasideQualification({ smoke: false, failures: [], rows: replayed }).qualified, false);
  const wrongCount = structuredClone(rows); wrongCount[2].emittedTokenReceipt.token_count = 79;
  assert.equal(productionLookasideQualification({ smoke: false, failures: [], rows: wrongCount }).qualified, false);
});
