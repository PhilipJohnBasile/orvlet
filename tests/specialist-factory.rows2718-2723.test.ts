// Run with: pnpm exec tsx --test tests/specialist-factory.rows2718-2723.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  RoundLedger, SpecialistRegistry, auditedGate, bandReceipt, compareRoutedToDense, filterTrainingData, fitCompositeReport, loadJudge, measurePassRates, presentAnswer, requireAuditedGate, selectBestOfN,
  type GateRule,
} from "../packages/shared/src/specialist-factory.ts";

const rules: GateRule[] = [{ id: "prefix", description: "p", must: "^fix: " }];
const gold = { good: ["fix: a", "fix: b", "fix: c"], bad: ["a", "b", "c"] };

test("2718: an unaudited or leaky gate cannot gate a filter or best-of-N; the receipt shows both rates", () => {
  const leaky = auditedGate([{ id: "any", description: "x", minChars: 1 }], gold);
  assert.equal(leaky.audit.usable, false);
  assert.throws(() => filterTrainingData(leaky, [{ answer: "x" }]), /not attachable/u);
  assert.throws(() => selectBestOfN(leaky, ["x"]), /not attachable/u);
  assert.throws(() => requireAuditedGate({ rules, audit: { ...leaky.audit, usable: true } }), /not built by auditedGate/u);
  const good = auditedGate(rules, gold);
  const filtered = filterTrainingData(good, [{ answer: "fix: ok" }, { answer: "nope" }]);
  assert.deepEqual([filtered.kept.length, filtered.dropped.length], [1, 1]);
  assert.deepEqual([filtered.receipt.falsePositiveRate, filtered.receipt.falseNegativeRate], [0, 0]);
  assert.equal(selectBestOfN(good, ["nope", "fix: second"]).index, 1);
  assert.equal(selectBestOfN(good, ["nope"]).answer, null);
});

test("2719: pass rates are measured k times and the band receipt records counts", async () => {
  let calls = 0;
  const measured = await measurePassRates({ call: async () => (++calls % 2 === 0 ? "fix: y" : "bad"), system: "s", rules, questions: ["q1", "q2"], runs: 4 });
  assert.deepEqual(measured.map((m) => m.runs), [4, 4]);
  const receipt = bandReceipt([{ question: "a", passes: 0, runs: 4 }, { question: "b", passes: 2, runs: 4 }, { question: "c", passes: 4, runs: 4 }], { min: 0.25, max: 0.75 });
  assert.deepEqual([receipt.total, receipt.kept, receipt.tooEasy, receipt.tooHard], [3, 1, 1, 1]);
});

test("2720: a composite of weak gates beats each single gate on false positives and exports a small judge", () => {
  const weakA: GateRule = { id: "a", description: "has x", must: "x" };
  const weakB: GateRule = { id: "b", description: "has y", must: "y" };
  const weakC: GateRule = { id: "c", description: "has z", must: "z" };
  const set = { good: ["xyz", "xyzw", "xyz1"], bad: ["x", "y", "z", "xy", "yz"] };
  const { report, judgeExport } = fitCompositeReport([{ id: "a", rules: [weakA] }, { id: "b", rules: [weakB] }, { id: "c", rules: [weakC] }], set);
  assert.ok(Object.values(report.single).every((entry) => entry.falsePositiveRate > 0));
  assert.equal(report.composite.falsePositiveRate, 0);
  assert.equal(report.beatsEverySingleGateOnFalsePositives, true);
  const judge = loadJudge(JSON.parse(JSON.stringify(judgeExport)));
  assert.equal(judge("xyz!").accepted, true);
  assert.equal(judge("xy").accepted, false);
  assert.ok(JSON.stringify(judgeExport).length < 2000);
});

test("2721: the fourth round is refused without external information, and each round reports what was added", () => {
  const ledger = new RoundLedger();
  assert.equal(ledger.startNext().round, 1);
  ledger.record([]);
  ledger.startNext();
  ledger.record([]);
  ledger.startNext();
  ledger.record([]);
  assert.throws(() => ledger.startNext(), /Round 4 and later/u);
  ledger.record([{ kind: "teacher_answer", count: 5 }]);
  assert.equal(ledger.startNext().round, 5);
  assert.deepEqual(ledger.report().map((r) => r.externalItems), [0, 0, 0, 5]);
});

test("2722: a registry routes by domain tag, falls back otherwise and is compared with a dense model", async () => {
  const registry = new SpecialistRegistry(async () => "base");
  registry.register({ id: "git", domains: ["git"], answer: async () => "fix: routed" });
  assert.throws(() => registry.register({ id: "git", domains: ["x"], answer: async () => "" }), /already registered/u);
  assert.equal((await registry.ask("GIT", "q")).routedTo, "git");
  assert.equal((await registry.ask("music", "q")).routedTo, "fallback");
  const result = await compareRoutedToDense({ registry, dense: async () => "no", cases: [{ domain: "git", question: "q", rules }, { domain: "git", question: "q2", rules }] });
  assert.deepEqual([result.routed, result.dense, result.n], [2, 0, 2]);
});

test("2723: failed and unverifiable answers never show the verified status", () => {
  assert.match(presentAnswer({ label: "verified", answer: "a" }), /^Status: verified/u);
  const failed = presentAnswer({ label: "failed", answer: "a", failed: ["prefix"] });
  const unverifiable = presentAnswer({ label: "unverifiable", answer: "a" });
  assert.match(failed, /^Status: failed/u);
  assert.match(unverifiable, /^Status: unverifiable/u);
  assert.doesNotMatch(failed.split("\n")[0]!, /verified \(/u);
  assert.doesNotMatch(unverifiable.split("\n")[0]!, /^Status: verified/u);
});
