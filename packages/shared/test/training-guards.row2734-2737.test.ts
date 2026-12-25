// Rows 2734-2737: adapter ship gate, fine-tune checkpoint guard, dataset completion gate, source ledger.
import assert from "node:assert/strict";
import test from "node:test";
import { evaluateThreeArmPanel } from "../src/adapter-blind-panel.js";
import { overfitReport, validateCheckpointInterval } from "../src/finetune-checkpoint-guard.js";
import { checkCompletionLengths } from "../src/dataset-completion-gate.js";
import { checkExportAsShippable, labelModel } from "../src/training-source-ledger.js";

const j = (a: number, p: number, fab = 0) => ({ promptId: "x", ranks: { base: 3, prompted_base: p, adapter: a }, fabrications: { base: 0, prompted_base: 0, adapter: fab } });
test("2734 adapter ships only when it beats prompted base with zero fabrication", () => {
  assert.equal(evaluateThreeArmPanel([j(2.58, 1.25)]).canShip, false);
  assert.equal(evaluateThreeArmPanel([j(1, 2)]).canShip, true);
  assert.equal(evaluateThreeArmPanel([j(1, 2, 1)]).canShip, false);
  assert.equal(evaluateThreeArmPanel([]).canShip, false);
});
test("2735 interval cap, overfit onset and best checkpoint", () => {
  assert.equal(validateCheckpointInterval(25).ok, true);
  assert.equal(validateCheckpointInterval(100).ok, false);
  const r = overfitReport([{ iteration: 25, valLoss: 2 }, { iteration: 50, valLoss: 1.2 }, { iteration: 300, valLoss: 2.49 }], [25, 50, 75, 300]);
  assert.equal(r?.bestIteration, 50);
  assert.equal(r?.recommendedCheckpoint, 50);
  assert.equal(r?.overfit, true);
  assert.equal(overfitReport([], [25]), null);
});
test("2736 a row whose boundary yields zero completion tokens refuses the dataset", () => {
  assert.equal(checkCompletionLengths([{ id: "a", totalTokens: 50, promptTokens: 20 }]).ok, true);
  const bad = checkCompletionLengths([{ id: "a", totalTokens: 50, promptTokens: 20 }, { id: "z", totalTokens: 40, promptTokens: 40 }]);
  assert.equal(bad.ok, false);
  assert.equal(bad.offenders[0].id, "z");
  assert.equal(checkCompletionLengths([{ id: "n", totalTokens: 9, promptTokens: 0 }]).ok, false);
});
test("2737 research-only or held sources block shippable export", () => {
  const ship = { id: "a", license: "MIT", lane: "ship" as const, provenance: "own" };
  assert.equal(checkExportAsShippable([ship]).allowed, true);
  const ro = { id: "gs-lf", license: "non-commercial", lane: "research-only" as const, provenance: "dataset" };
  assert.equal(labelModel([ship, ro]).label, "research-only");
  assert.equal(checkExportAsShippable([ship, { ...ro, lane: "held" }]).allowed, false);
  assert.equal(checkExportAsShippable([{ ...ship, license: "" }]).allowed, false);
});
