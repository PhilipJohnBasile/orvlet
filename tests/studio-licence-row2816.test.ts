// Row 2816 (specs/model-studio-licence-row2816.md): the licence check by category and intended use, the worst verdict
// across parents, and a derived model card listing parents, data, recipe and measured scores.
import assert from "node:assert/strict";
import test from "node:test";
import { buildStudioDerivedModelCard, checkLicence, presetHyperparameters, worstLicenceVerdict, type LicenceUse } from "../packages/shared/src/train-and-export/index.ts";

const lic = (category: string, name = `${category}-1.0`) => ({ category, name, requiresAcceptance: false, summary: "" }) as never;
const outcome = (category: string, use: LicenceUse) => checkLicence("base", category === "none" ? null : lic(category), use).outcome;

test("licence outcomes by category and use", () => {
  assert.deepEqual(["personal", "internal", "redistribute", "commercial"].map((u) => outcome("permissive", u as LicenceUse)), ["allow", "allow", "allow", "allow"]);
  assert.deepEqual(["personal", "internal", "redistribute", "commercial"].map((u) => outcome("non-commercial", u as LicenceUse)), ["allow", "allow", "warn", "block"]);
  assert.deepEqual(["personal", "internal", "redistribute", "commercial"].map((u) => outcome("restrictive", u as LicenceUse)), ["warn", "warn", "block", "warn"]);
  assert.deepEqual(["personal", "internal", "redistribute", "commercial"].map((u) => outcome("copyleft", u as LicenceUse)), ["allow", "allow", "warn", "warn"]);
  assert.deepEqual(["personal", "internal", "redistribute", "commercial"].map((u) => outcome("none", u as LicenceUse)), ["warn", "warn", "block", "block"]);
});

test("the worst verdict wins", () => {
  const a = checkLicence("a", lic("permissive"), "commercial");
  const b = checkLicence("b", lic("non-commercial"), "commercial");
  assert.equal(worstLicenceVerdict([a, b])!.parent, "b");
  assert.equal(worstLicenceVerdict([]), undefined);
});

test("the card names parents, data, recipe and measured scores, and the licence verdict", () => {
  const record = {
    id: "a1", name: "Support v1", baseModel: "mlx/base", datasetName: "tickets.jsonl", datasetSHA256: "d".repeat(64), trainExamples: 90, validExamples: 10,
    hyperparameters: presetHyperparameters("quick"), iterations: 100, finalTrainLoss: 1.5, finalValidLoss: 1.7, adapterSHA256: "a".repeat(64),
  } as never;
  const report = { metric: { label: "Held-out NLL", unit: "nats/token" }, evaluation: { split: "validation", evaluatedRows: 10 }, measurements: { baseModel: { status: "measured", value: 2.1 }, trainedAdapter: { status: "measured", value: 1.7 } } } as never;
  const { markdown, verdict } = buildStudioDerivedModelCard({ record, baseModelName: "Base 1B", license: lic("non-commercial", "Research License"), use: "commercial", reports: [report], measurements: [{ label: "accuracy on set", value: 0.8 }], derived: [{ name: "support-fused", kind: "fuse" }], generatedAt: 0 });
  assert.equal(verdict.outcome, "block");
  for (const needle of ["# Support v1", "`mlx/base` (Base 1B); licence: Research License", "**BLOCK**", "tickets.jsonl", "d".repeat(64), "| Seed |", "Held-out NLL (validation, 10 rows): base 2.1000, adapter 1.7000", "accuracy on set: 0.8", "support-fused (fuse)", "1.7000"]) {
    assert.ok(markdown.includes(needle), needle);
  }
});
