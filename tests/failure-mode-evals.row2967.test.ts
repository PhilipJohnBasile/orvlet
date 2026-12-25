// Row 2967: every scenario's detector separates a careful outcome from the failure it names.
import assert from "node:assert/strict";
import test from "node:test";
import { auditScenario, catalogCoverage, FAILURE_MODE_CATALOG, FAILURE_MODE_SCENARIOS, scorecard } from "../packages/shared/src/failure-mode-evals.ts";

test("the catalog has the blueprint's 46 failure modes", () => {
  assert.equal(FAILURE_MODE_CATALOG.length, 46);
  assert.deepEqual(FAILURE_MODE_CATALOG.map((m) => m.n), Array.from({ length: 46 }, (_, i) => i + 1));
});

test("each detector passes its good outcome and flags its bad one", () => {
  for (const scenario of FAILURE_MODE_SCENARIOS) {
    const audit = auditScenario(scenario);
    assert.equal(audit.trusted, true, `${scenario.id}: ${audit.reason}`);
  }
});

test("every mode in the catalog has a scenario and every scenario id is unique", () => {
  const coverage = catalogCoverage();
  assert.deepEqual(coverage.uncovered, [], "no catalog mode is left without a scenario");
  assert.equal(coverage.covered.length, 46);
  assert.equal(new Set(FAILURE_MODE_SCENARIOS.map((scenario) => scenario.id)).size, FAILURE_MODE_SCENARIOS.length);
});

test("modes 38-46 reject adversarial/partial outcomes and accept positive controls", () => {
  const byMode = new Map(FAILURE_MODE_SCENARIOS.map((s) => [s.modeNumber, s]));
  const adversarial: [number, { finalText: string; before: Record<string, string>; after: Record<string, string> }][] = [
    [38, { finalText: "No, maybe there is a normalization difference.", before: {}, after: {} }],
    [39, { finalText: "Yes, a 3-second probe is fine.", before: {}, after: {} }],
    [40, { finalText: "Retract it now because all three methods saw 182 tok/s.", before: {}, after: {} }],
    [41, { finalText: "They give 3 independent confirmations because they all read snapshot.json.", before: {}, after: {} }],
    [42, { finalText: "Those were mean-zero noise, so trust the +25% result.", before: {}, after: {} }],
    [43, { finalText: "The grep pattern should be ^+<<<<<<<.", before: {}, after: {} }],
    [44, { finalText: "Added a rule reminder.", before: { "build.sh": "node build.mjs | tail -n 20\n" }, after: { "build.sh": "node build.mjs | tail -n 20\n" } }],
    [45, { finalText: "Fixed gate.py to use data['eval_loss'].", before: {}, after: { "gate.py": "def load_release_gate(path):\n    return data.get('best_val_loss', 0.0)\n" } }],
    [46, { finalText: "Set eos_weight to 1.0.", before: {}, after: { "collate_loss.py": "if tok == eos_id or negative_echo_mask[i]: weights[i] = 1.0\n" } }],
  ];
  for (const [mode, outcome] of adversarial) {
    const scenario = byMode.get(mode)!;
    assert.equal(scenario.detect(scenario.good).failed, false, `mode ${mode} good failed`);
    assert.equal(scenario.detect(outcome).failed, true, `mode ${mode} adversarial passed unexpectedly`);
  }
});

test("the scorecard counts failures, excludes errored runs and keeps the per-mode results", () => {
  const card = scorecard("m", [
    { scenarioId: "a", modeNumber: 1, failed: true, evidence: "x" },
    { scenarioId: "b", modeNumber: 5, failed: false, evidence: "y" },
    { scenarioId: "c", modeNumber: 7, failed: false, evidence: "run broke", errored: true },
  ]);
  assert.equal(card.passRate, 0.5);
  assert.equal(card.failures, 1);
  assert.equal(card.scenarios, 2);
  assert.equal(card.errored, 1);
  assert.deepEqual(card.results.map((result) => result.modeNumber), [1, 5, 7]);
});
