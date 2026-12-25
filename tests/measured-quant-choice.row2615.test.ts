// Run with: pnpm exec tsx --test tests/measured-quant-choice.row2615.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  measuredQuantFamilyForRepository,
  measuredQuantFamilySchema,
  recommendMeasuredQuant,
  type MeasuredQuantFamily,
} from "../packages/shared/src/measured-quant-choice.ts";

const run = (quantization: string, tps: number, passed: number, gb: number) => ({
  repositoryId: `org/model-${quantization}`, quantization, sizeBytes: gb * 1e9,
  decodeTokensPerSecond: tps, codingPassed: passed, codingTotal: 4, receipt: "r.json",
});
const family = (runs: ReturnType<typeof run>[]): MeasuredQuantFamily => measuredQuantFamilySchema.parse({
  family: "Model", measuredOn: { chip: "Apple M5 Max", ramBytes: 137438953472, date: "2026-10-31" }, limits: "Four coding prompts.", runs,
});

test("picks the fastest quantization within one coding check of the best", () => {
  const choice = recommendMeasuredQuant(family([run("2-bit", 120, 1, 10), run("4-bit", 90, 3, 19), run("6-bit", 60, 4, 28)]))!;
  assert.equal(choice.recommended.quantization, "4-bit");
  assert.deepEqual(choice.belowBar.map((entry) => entry.quantization), ["2-bit"]);
  assert.match(choice.reason, /3 of 4/u);
});

test("a fast low-quality quant is never chosen, and ties on speed go to the smaller download", () => {
  assert.equal(recommendMeasuredQuant(family([run("2-bit", 200, 0, 10), run("4-bit", 80, 4, 19)]))!.recommended.quantization, "4-bit");
  assert.equal(recommendMeasuredQuant(family([run("5-bit", 100, 4, 24), run("4-bit", 99, 4, 19)]))!.recommended.quantization, "4-bit");
});

test("fewer than two measured runs recommend nothing; invalid counts are refused", () => {
  assert.equal(recommendMeasuredQuant(family([run("4-bit", 80, 4, 19)])), undefined);
  assert.throws(() => family([run("4-bit", 80, 5, 19)]));
});

test("a repository is matched to its family case-insensitively", () => {
  const fam = family([run("4-bit", 80, 4, 19), run("6-bit", 60, 4, 28)]);
  assert.equal(measuredQuantFamilyForRepository([fam], "ORG/Model-6-bit"), fam);
  assert.equal(measuredQuantFamilyForRepository([fam], "other/x"), undefined);
});
