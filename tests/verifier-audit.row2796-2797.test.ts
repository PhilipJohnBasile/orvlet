// Run with: node --import tsx --test tests/verifier-audit.row2796-2797.test.ts
// Rows 2796 and 2797 (specs/verifier-audit-row2796-2797.md): gold-set audit gate and a composite verifier whose lower
// held-out false-positive rate is demonstrated on seeded synthetic weak checks with known noise.
import assert from "node:assert/strict";
import test from "node:test";
import {
  auditVerifier, fitCompositeVerifier, parseCompositeVerifierReport, parseVerifierAuditReport, requireAuditedVerifier,
  VerifierRefusedError, type GoldSample, type NamedCheck,
} from "../packages/shared/src/train-and-export/index.ts";

interface Synth { truth: "good" | "bad"; u: number[] }
function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// Known noise per check: P(pass | bad) = fpr, P(fail | good) = fnr. Errors are independent across checks.
const NOISE = [
  { name: "tests", fpr: 0.30, fnr: 0.08 }, { name: "schema", fpr: 0.35, fnr: 0.05 },
  { name: "regex", fpr: 0.40, fnr: 0.10 }, { name: "judge", fpr: 0.25, fnr: 0.15 },
];
function makeGold(n: number, seed: number, correlated = false): GoldSample<Synth>[] {
  const r = rng(seed);
  return Array.from({ length: n }, (_, i) => {
    const shared = r();
    const u = NOISE.map(() => (correlated ? shared : r()));
    return { id: `s${i}`, label: i % 2 === 0 ? "good" : "bad", sample: { truth: i % 2 === 0 ? "good" : "bad", u } } as GoldSample<Synth>;
  });
}
const checks: NamedCheck<Synth>[] = NOISE.map((n, j) => ({
  name: n.name,
  check: (s: Synth) => (s.truth === "good" ? s.u[j]! >= n.fnr : s.u[j]! < n.fpr),
}));

test("audit reports FP/FN rates and refuses a verifier whose false-positive rate exceeds the limit", async () => {
  const gold = makeGold(400, 7);
  const weak = await auditVerifier(checks[2]!.check, gold, { maxFalsePositiveRate: 0.1 }, "regex");
  assert.equal(weak.usable, false);
  assert.ok(weak.falsePositiveRate! > 0.3 && weak.falsePositiveRate! < 0.5);
  assert.ok(weak.falseNegativeRate! < 0.2);
  assert.match(weak.reasons.join(" "), /exceeds the limit/);
  assert.throws(() => requireAuditedVerifier(checks[2]!.check, weak), VerifierRefusedError);
  const lenient = await auditVerifier(checks[2]!.check, gold, { maxFalsePositiveRate: 0.6 });
  assert.equal(lenient.usable, true);
  assert.equal(requireAuditedVerifier(checks[2]!.check, lenient), checks[2]!.check);
  const perfect = await auditVerifier((s: Synth) => s.truth === "good", gold, { maxFalsePositiveRate: 0 });
  assert.equal(perfect.usable, true);
  assert.equal(perfect.falsePositives, 0);
});

test("audit refuses a gold set missing a class, and a verifier that throws", async () => {
  const onlyGood = makeGold(40, 3).filter((g) => g.label === "good");
  const a = await auditVerifier(() => true, onlyGood, { maxFalsePositiveRate: 0.5 });
  assert.equal(a.usable, false);
  assert.equal(a.falsePositiveRate, null);
  assert.match(a.reasons.join(" "), /bad samples/);
  const b = await auditVerifier(() => { throw new Error("boom"); }, makeGold(60, 3), { maxFalsePositiveRate: 0.5 });
  assert.equal(b.errors, 60);
  assert.equal(b.usable, false);
  await assert.rejects(auditVerifier(() => true, [], { maxFalsePositiveRate: 2 }), RangeError);
});

test("async verifiers are audited and the report round-trips through the zod schema", async () => {
  const report = await auditVerifier(async (s: Synth) => s.truth === "good", makeGold(40, 5), { maxFalsePositiveRate: 0.1 }, "async-oracle");
  assert.deepEqual(parseVerifierAuditReport(JSON.parse(JSON.stringify(report))), report);
  assert.throws(() => parseVerifierAuditReport({ ...report, falsePositiveRate: 1.5 }));
});

test("composite of independent weak checks has a lower held-out false-positive rate than the best single check", async () => {
  const gold = makeGold(3000, 11);
  const { verifier, report } = await fitCompositeVerifier(checks, gold, { maxFalsePositiveRate: 0.15, maxFalseNegativeRate: 0.25, seed: 99 });
  assert.equal(report.trainSize + report.heldOutSize, 3000);
  assert.equal(report.compositeBeatsBestSingle, true, JSON.stringify(report.notes));
  const comp = report.heldOutComposite.falsePositiveRate!, single = report.bestSingle!.falsePositiveRate!;
  assert.ok(comp < single * 0.6, `composite ${comp} vs best single ${single}`);
  assert.ok(report.heldOutComposite.falseNegativeRate! <= 0.25);
  assert.ok(report.weights.every((w) => w > 0), "every informative check gets positive weight");
  // Independent confirmation on a fresh gold set the fit never saw.
  const fresh = makeGold(2000, 12345);
  const freshAudit = await auditVerifier(verifier, fresh, { maxFalsePositiveRate: 0.15 }, "composite-fresh");
  const bestFresh = Math.min(...(await Promise.all(checks.map(async (c) => (await auditVerifier(c.check, fresh, { maxFalsePositiveRate: 1 })).falsePositiveRate!))));
  assert.ok(freshAudit.falsePositiveRate! < bestFresh, `fresh composite ${freshAudit.falsePositiveRate} vs best single ${bestFresh}`);
  assert.equal(report.audit.name, "composite");
  assert.deepEqual(parseCompositeVerifierReport(JSON.parse(JSON.stringify(report))), report);
});

test("the fit is deterministic for a seed and held-out samples are disjoint from train", async () => {
  const gold = makeGold(600, 21);
  const a = await fitCompositeVerifier(checks, gold, { maxFalsePositiveRate: 0.2, seed: 5 });
  const b = await fitCompositeVerifier(checks, gold, { maxFalsePositiveRate: 0.2, seed: 5 });
  assert.deepEqual(a.report, b.report);
  const c = await fitCompositeVerifier(checks, gold, { maxFalsePositiveRate: 0.2, seed: 6 });
  assert.notDeepEqual(a.report.heldOutComposite, c.report.heldOutComposite);
  assert.ok(a.report.trainSize > 0 && a.report.heldOutSize > 0);
});

test("fully correlated checks are not claimed to help: the report says so honestly", async () => {
  const gold = makeGold(2000, 31, true);
  const { report } = await fitCompositeVerifier(checks, gold, { maxFalsePositiveRate: 0.3, seed: 2 });
  if (!report.compositeBeatsBestSingle) assert.match(report.notes.join(" "), /did not achieve a lower/);
  // Whatever the verdict, it must be consistent with the reported numbers.
  const c = report.heldOutComposite.falsePositiveRate!, s = report.bestSingle!.falsePositiveRate!;
  assert.equal(report.compositeBeatsBestSingle, c < s && report.heldOutComposite.falseNegativeRate! <= report.maxFalseNegativeRate);
  const alwaysPass = await auditVerifier(async () => true, gold, { maxFalsePositiveRate: 0.3 });
  assert.equal(alwaysPass.usable, false);
});

test("a composite that exceeds the user's limit is itself refused by the audit", async () => {
  const gold = makeGold(1000, 41);
  const { report } = await fitCompositeVerifier(checks, gold, { maxFalsePositiveRate: 0.0001, seed: 3 });
  if (report.heldOutComposite.falsePositiveRate! > 0.0001) assert.equal(report.audit.usable, false);
  await assert.rejects(fitCompositeVerifier([], gold, { maxFalsePositiveRate: 0.1 }), RangeError);
});
