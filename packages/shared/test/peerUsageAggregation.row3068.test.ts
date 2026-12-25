import assert from "node:assert/strict";
import test from "node:test";
import { aggregateUsage, type EnvironmentUsageReport } from "../src/peer-environments-placement.js";

const report = (environmentId: string, patch: Partial<EnvironmentUsageReport> = {}): EnvironmentUsageReport => ({
  environmentId,
  name: environmentId,
  status: "ready",
  tokens: 0,
  costUsd: 0,
  ...patch,
});

test("row 3068: a scanning environment marks the figure updating and contributes no tokens", () => {
  const totals = aggregateUsage([
    report("this-mac", { tokens: 1_234, costUsd: 0.5 }),
    report("peer", { status: "scanning" }),
  ], null);
  assert.deepEqual(totals.scanning, ["peer"]);
  assert.equal(totals.complete, false, "a partial total is never presented as final");
  assert.equal(totals.tokens, 1_234, "the scanning peer is not estimated");
  assert.deepEqual(totals.counted, ["this-mac"]);
});

test("row 3068: the environment filter sums only the chosen environment", () => {
  const reports = [
    report("this-mac", { tokens: 100, costUsd: 1 }),
    report("peer", { tokens: 2_000, costUsd: 3 }),
  ];
  assert.deepEqual(aggregateUsage(reports, new Set(["peer"])), {
    tokens: 2_000,
    costUsd: 3,
    scanning: [],
    notices: [],
    complete: true,
    counted: ["peer"],
  });
});

test("row 3068: an unavailable reader adds a notice instead of a partial or guessed total", () => {
  const totals = aggregateUsage([
    report("this-mac", { tokens: 100, costUsd: 1 }),
    report("revoked", { status: "unavailable", tokens: undefined, costUsd: undefined, notice: "Linked Mac did not allow this link to read usage." }),
  ], null);
  assert.equal(totals.complete, false);
  assert.equal(totals.tokens, 100);
  assert.deepEqual(totals.notices, [{ environmentId: "revoked", notice: "Linked Mac did not allow this link to read usage." }]);
});

test("row 3068: two environments reading the same history count it once", () => {
  const totals = aggregateUsage([
    report("machine-a", { tokens: 50, costUsd: 0.25, historyKey: "account-1" }),
    report("machine-b", { tokens: 50, costUsd: 0.25, historyKey: "account-1" }),
    report("machine-c", { tokens: 7, costUsd: 0.1, historyKey: "account-2" }),
  ], null);
  assert.equal(totals.tokens, 57);
  assert.deepEqual(totals.counted, ["machine-a", "machine-c"]);
});
