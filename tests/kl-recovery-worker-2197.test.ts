// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2197: hermetic tests for the KL recovery worker orchestration (pure, no child process).
// Run with: node --test tests/kl-recovery-worker-2197.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  adjudicateSchedule,
  buildRecoveryConfig,
  canonicalJson,
  parseRecoveryReport,
  signReport,
  spawnArgsFor,
  verifyReportSignature,
} from "../packages/desktop/src/main/training/klRecoveryWorker2197.ts";

test("canonicalJson matches Python json.dumps(sort_keys, compact)", () => {
  const value = { z: 1, a: { b: 2, c: [true, null, "x"] }, d: "str" };
  assert.equal(canonicalJson(value), '{"a":{"b":2,"c":[true,null,"x"]},"d":"str","z":1}');
});

test("a Python-produced signature verifies (cross-language canonical form)", () => {
  // Canonical form and SHA-256 computed by python3 sign_report over this exact unsigned body:
  //   {"bits":4,"distill":{"stepsToTarget":40},"fewerStepsThanQat":true,"format":"orvlet.kl-recovery-report",
  //    "groupSize":64,"qat":{"stepsToTarget":120},"stepSchedules":[{"budget":20,"heldOutScore":78,"withinTolerance":false}],
  //    "version":1,"withinTolerance":true}
  const report: Record<string, unknown> = {
    format: "orvlet.kl-recovery-report", version: 1, bits: 4, groupSize: 64,
    withinTolerance: true, fewerStepsThanQat: true,
    distill: { stepsToTarget: 40 }, qat: { stepsToTarget: 120 },
    stepSchedules: [{ budget: 20, heldOutScore: 78, withinTolerance: false }],
    signature: "8ffb12d575f8e935b83188d491ccf31e325af2467f68b6af36bdddd1c2c49426",
  };
  assert.equal(verifyReportSignature(report), true);
  (report as { bits: number }).bits = 5;
  assert.equal(verifyReportSignature(report), false);
});

test("signing round-trips, detects tampering and supports a shared secret", () => {
  const report = { format: "orvlet.kl-recovery-report", bits: 4, groupSize: 64 };
  const signed = signReport(report);
  assert.equal(signed.signatureKind, "sha256");
  assert.equal((signed.signature as string).length, 64);
  assert.equal(verifyReportSignature(signed), true);
  (signed as { bits: number }).bits = 5;
  assert.equal(verifyReportSignature(signed), false);

  const hmac = signReport(report, "local-nonce");
  assert.equal(hmac.signatureKind, "hmac-sha256");
  assert.equal(verifyReportSignature(hmac, "local-nonce"), true);
  assert.equal(verifyReportSignature(hmac, "wrong"), false);
});

test("the spawn uses python3 isolated mode", () => {
  const { command, args } = spawnArgsFor("/tmp/cfg.json", "/abs/orvlet_kl_recovery_worker.py");
  assert.equal(command, "python3");
  assert.deepEqual(args, ["-I", "/abs/orvlet_kl_recovery_worker.py", "recover", "/tmp/cfg.json"]);
});

test("buildRecoveryConfig fills defaults and refuses bad budgets", () => {
  const config = buildRecoveryConfig({ teacher: "/m/t", coreset: "/m/c.jsonl", heldOut: "/m/h.jsonl", out: "/m/r.json" });
  assert.equal(config.bits, 4);
  assert.deepEqual(config.stepBudgets, [20, 40, 80, 120]);
  assert.throws(() => buildRecoveryConfig({ teacher: "/m/t", coreset: "/m/c", heldOut: "/m/h", out: "/m/r", stepBudgets: [0] }), /positive integer/);
  assert.throws(() => buildRecoveryConfig({ teacher: "", coreset: "/m/c", heldOut: "/m/h", out: "/m/r" }), /required/);
});

const validReport = {
  format: "orvlet.kl-recovery-report", bits: 4, groupSize: 64, teacherScore: 82.4,
  quantizedStartScore: 70.0, target: 81.4, heldOutRows: 32, coresetRows: 64,
  coresetDigest: "a".repeat(64), heldOutDigest: "b".repeat(64),
  distill: { stepsToTarget: 40, finalScore: 81.6 }, qat: { stepsToTarget: 120, finalScore: 81.9 },
  stepSchedules: [{ budget: 40, heldOutScore: 81.6, withinTolerance: true }],
  withinTolerance: true, fewerStepsThanQat: true,
};

test("parseRecoveryReport accepts a valid report and rejects a malformed one", () => {
  const signed = signReport(validReport as unknown as Record<string, unknown>);
  const parsed = parseRecoveryReport(JSON.stringify(signed));
  assert.equal(parsed.format, "orvlet.kl-recovery-report");
  assert.equal(parsed.distill.stepsToTarget, 40);
  assert.throws(() => parseRecoveryReport(JSON.stringify({ format: "wrong", signature: "x" })), /not an orvlet/);
  assert.throws(() => parseRecoveryReport(JSON.stringify({ ...validReport, coresetDigest: "short", signature: "x" })), /64-hex/);
  assert.throws(() => parseRecoveryReport(JSON.stringify({ ...validReport, stepSchedules: [{ budget: 1 }], signature: "x" })), /stepSchedules/);
});

test("adjudicateSchedule compares recovery steps against QAT", () => {
  const verdict = adjudicateSchedule(parseRecoveryReport(JSON.stringify(signReport(validReport as unknown as Record<string, unknown>))));
  assert.equal(verdict.fewerStepsThanQat, true);
  assert.equal(verdict.stepRatio, 40 / 120);
  assert.equal(verdict.schedules.length, 1);

  const slower = adjudicateSchedule(parseRecoveryReport(JSON.stringify(signReport({
    ...validReport, distill: { stepsToTarget: 200, finalScore: 81.6 }, qat: { stepsToTarget: 120, finalScore: 81.9 },
  } as unknown as Record<string, unknown>))));
  assert.equal(slower.fewerStepsThanQat, false);
  assert.equal(slower.stepRatio, 200 / 120);
});
