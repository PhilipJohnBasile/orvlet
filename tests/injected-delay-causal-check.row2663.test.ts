// Run with: pnpm exec tsx --test tests/injected-delay-causal-check.row2663.test.ts
import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error plain ESM script
import { analyze, shuffled } from "../scripts/injected-delay-causal-check.mjs";

const design = { doses: [0, 16], tokens: 10, readsPerToken: 10 };
const mk = (diffs: number[]) => diffs.flatMap((d, i) => [
  { block: i + 1, doseMs: 0, decodeSeconds: 10, ioP50Ms: 1 },
  { block: i + 1, doseMs: 16, decodeSeconds: 10 + d, ioP50Ms: 17 },
]);

test("consistent positive paired differences are CONFIRMED with the earlier-study-shaped interval", () => {
  const r = analyze(mk([1.6, 1.62, 1.58, 1.61, 1.59]), design);
  assert.equal(r.verdict, "CONFIRMED");
  assert.ok(r.ci95Mean[0] > 1.5 && r.ci95Mean[1] < 1.7);
});

test("no effect with a working manipulation check is REFUTED; noise is INCONCLUSIVE; a broken check never confirms", () => {
  assert.equal(analyze(mk([0.01, -0.02, 0.0, 0.015, -0.01]), design).verdict, "REFUTED");
  assert.equal(analyze(mk([1.6, -0.5, 2.5, -1, 3]), design).verdict, "INCONCLUSIVE");
  const broken = mk([1.6, 1.6, 1.6]).map((a) => ({ ...a, ioP50Ms: 1 }));
  assert.equal(analyze(broken, design).verdict, "INCONCLUSIVE");
  assert.equal(analyze(mk([1.6, 1.6]), design).verdict, "INCONCLUSIVE");
});

test("shuffling is seeded and complete", () => {
  let s = 1; const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
  assert.deepEqual([...shuffled([0, 4, 10, 16], rnd)].sort((a, b) => a - b), [0, 4, 10, 16]);
});
