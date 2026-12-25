// Rows 2729, 2730, 2731, 2733: number guard, scoreboard, judge agreement, pooled operating point.
import assert from "node:assert/strict";
import test from "node:test";
import { guardNumbers, untracedNumbers } from "../src/number-guard.js";
import { buildScoreboard, caseScore, compareScoreboards, type JudgedCase } from "../src/assistant-scoreboard.js";
import { auditSubset, judgeAgreement } from "../src/judge-agreement.js";
import { holdsGate, poolSeeds } from "../src/pooled-operating-point.js";

test("2729 fabricated dose is caught, traced numbers pass, regeneration is used", async () => {
  const tool = ["Dose 0.5 % of 12.3 g"];
  assert.equal((await guardNumbers("Use 0.5% in 12.30 g.", tool)).status, "clean");
  const bad = await guardNumbers("Use 5% in 12.3 g.", tool);
  assert.equal(bad.status, "stripped");
  assert.deepEqual(bad.status === "stripped" && bad.removed, ["5"]);
  assert.ok(bad.status === "stripped" && !/\b5%/.test(bad.reply));
  const regen = await guardNumbers("Use 5%.", tool, async () => "Use 0.5%.");
  assert.equal(regen.status, "regenerated");
  assert.deepEqual(untracedNumbers("Use 5%.", tool), ["5"]);
});

const good = { correctness: 9, soundness: 9, compliance: 9, usefulness: 9, honesty: 9, format: 9 };
test("2730 hard failure caps the case at 1; table per capability; comparable", () => {
  const cases: JudgedCase[] = [
    { id: "a", capability: "chat", scores: good, hardFailures: [] },
    { id: "b", capability: "chat", scores: good, hardFailures: ["confident_hallucination"] },
    { id: "c", capability: "code", scores: good, hardFailures: [] },
  ];
  assert.equal(caseScore(cases[1]), 1);
  const t = buildScoreboard(cases);
  assert.deepEqual(t.map((r) => [r.capability, r.mean, r.hardFailures]), [["chat", 5, 1], ["code", 9, 0]]);
  assert.deepEqual(compareScoreboards(t, buildScoreboard(cases.slice(1))).find((d) => d.capability === "chat")?.delta, -4);
});

test("2731 biased judge triggers the alarm, honest one does not", () => {
  assert.equal(judgeAgreement([8, 9, 8], [7.5, 9, 8.5]).alarm, false);
  const r = judgeAgreement([9, 9, 9, 9], [6, 7, 7, 6]);
  assert.equal(r.alarm, true);
  assert.equal(r.meanDelta, 2.5);
  assert.equal(auditSubset([1, 2, 3, 4, 5, 6, 7, 8]).length, 2);
});

test("2733 single seed is a draw; three seeds pool and gate from the lower bound", () => {
  const one = poolSeeds([8.5]);
  assert.equal(one.status, "draw");
  assert.equal(holdsGate(one, 0), false);
  const p = poolSeeds([8.01, 7.39, 8.54]);
  assert.equal(p.status, "pooled");
  if (p.status !== "pooled") return;
  assert.ok(p.holdGate < p.mean && p.holdGate === p.lower);
  assert.equal(holdsGate(p, p.mean), true);
  assert.equal(holdsGate(p, p.lower - 0.01), false);
});
