// Run with: pnpm exec tsx --test packages/desktop/src/main/training/trainingVerifierLab.test.ts
// Real one-shot subprocesses (node scripts) through the verifier lab handler (rows 2796, 2797, 2798).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startTrainingProcess } from "./trainingProcess.js";
import { launchArguments, runVerifierLab, verifierEnvironment, type VerifierLabDeps } from "./trainingVerifierLab.js";

const context = { python: async () => "/nonexistent/python", models: async () => [] };

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "verifier-lab-"));
  const deps: VerifierLabDeps = { startProcess: startTrainingProcess, workerScript: join(dir, "orvlet_train.py"), env: { PATH: "/usr/bin" }, root: join(dir, "lab"), now: Date.now };
  const arithmetic = join(dir, "arithmetic.mjs");
  await writeFile(arithmetic, `let t="";process.stdin.on("data",c=>t+=c).on("end",()=>{const s=JSON.parse(t);process.exit(s.a+s.b===s.answer?0:1)});`);
  const always = join(dir, "always.mjs");
  await writeFile(always, `process.stdin.resume();process.stdin.on("end",()=>process.exit(0));`);
  const flag = join(dir, "flag.mjs");
  await writeFile(flag, `let t="";process.stdin.on("data",c=>t+=c).on("end",()=>{const s=JSON.parse(t);process.exit(s[process.argv[2]]===1?0:1)});`);
  const lines = (samples: { sample: unknown; label: string }[]) => samples.map((item) => JSON.stringify(item)).join("\n");
  const gold = join(dir, "gold.jsonl");
  await writeFile(gold, lines([
    ...Array.from({ length: 10 }, (_, i) => ({ sample: { a: i, b: 2, answer: i + 2 }, label: "good" })),
    ...Array.from({ length: 10 }, (_, i) => ({ sample: { a: i, b: 2, answer: i + 3 }, label: "bad" })),
  ]));
  const feature = join(dir, "feature-gold.jsonl");
  await writeFile(feature, lines([
    ...Array.from({ length: 20 }, () => ({ sample: { a: 1, b: 1 }, label: "good" })),
    ...Array.from({ length: 8 }, () => ({ sample: { a: 1, b: 0 }, label: "bad" })),
    ...Array.from({ length: 8 }, () => ({ sample: { a: 0, b: 1 }, label: "bad" })),
    ...Array.from({ length: 4 }, () => ({ sample: { a: 0, b: 0 }, label: "bad" })),
  ]));
  return { dir, deps, arithmetic, always, flag, gold, feature, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("a correct verifier is accepted and an always-pass verifier is refused with reasons; both are stored", async () => {
  const f = await fixture();
  try {
    const good = await runVerifierLab(f.deps, { action: "audit", command: [process.execPath, f.arithmetic], goldPath: f.gold, maxFalsePositiveRate: 0.1 }, context);
    assert.equal(good.audit?.report.usable, true);
    assert.equal(good.audit?.report.falsePositives, 0);
    assert.equal(good.audit?.report.falseNegatives, 0);
    const bad = await runVerifierLab(f.deps, { action: "audit", command: [process.execPath, f.always], goldPath: f.gold, maxFalsePositiveRate: 0.1 }, context);
    assert.equal(bad.audit?.report.usable, false);
    assert.equal(bad.audit?.report.falsePositiveRate, 1);
    assert.match(bad.audit?.report.reasons.join(" ") ?? "", /false-positive rate 1\.000 exceeds the limit 0\.1/u);
    const listed = await runVerifierLab(f.deps, { action: "list" }, context);
    assert.equal(listed.audits?.length, 2);
  } finally {
    await f.cleanup();
  }
});

test("a composite of two weak checks beats the best single check on held-out data", async () => {
  const f = await fixture();
  try {
    const result = await runVerifierLab(f.deps, { action: "composite", checks: [{ name: "a", command: [process.execPath, f.flag, "a"] }, { name: "b", command: [process.execPath, f.flag, "b"] }], goldPath: f.feature, maxFalsePositiveRate: 0.2, seed: 3 }, context);
    const report = result.composite!;
    assert.equal(report.compositeBeatsBestSingle, true, JSON.stringify(report));
    assert.equal(report.heldOutComposite.falsePositiveRate, 0);
    assert.ok((report.bestSingle?.falsePositiveRate ?? 0) > 0, "the best single check still passes some bad samples");
  } finally {
    await f.cleanup();
  }
});

test("banding refuses an unknown, refused or edited verifier before loading any model", async () => {
  const f = await fixture();
  try {
    const band = (auditId: string) => ({ action: "band" as const, auditId, datasetPath: "/d.jsonl", model: "m", k: 2, easyMin: 0.8, hardMax: 0.3 });
    await assert.rejects(runVerifierLab(f.deps, band("000000000000"), context), /no stored audit/u);
    const bad = await runVerifierLab(f.deps, { action: "audit", command: [process.execPath, f.always], goldPath: f.gold, maxFalsePositiveRate: 0.1 }, context);
    await assert.rejects(runVerifierLab(f.deps, band(bad.audit!.id), context), /refused: false-positive rate/u);
    const good = await runVerifierLab(f.deps, { action: "audit", command: [process.execPath, f.arithmetic], goldPath: f.gold, maxFalsePositiveRate: 0.1 }, context);
    await writeFile(f.arithmetic, `process.exit(0)`);
    await assert.rejects(runVerifierLab(f.deps, band(good.audit!.id), context), /changed since it was audited/u);
  } finally {
    await f.cleanup();
  }
});

test("commands run without a shell or inherited environment, and an invalid gold set is explained", async () => {
  assert.deepEqual(launchArguments(["/bin/x", "a b"], false), { command: "/bin/x", args: ["a b"] });
  assert.deepEqual(launchArguments(["/bin/x", "a"], true).args.slice(-2), ["/bin/x", "a"]);
  const env = verifierEnvironment("/scratch");
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "LANG", "PATH", "PYTHONDONTWRITEBYTECODE", "PYTHONNOUSERSITE", "TMPDIR"]);
  const f = await fixture();
  try {
    await writeFile(f.gold, "not json");
    await assert.rejects(runVerifierLab(f.deps, { action: "audit", command: [process.execPath, f.arithmetic], goldPath: f.gold, maxFalsePositiveRate: 0.1 }, context), /Gold set line 1/u);
    const written = await readFile(join(f.deps.root, "audits.json"), "utf8").catch(() => "");
    assert.equal(written, "", "nothing is stored for a failed audit");
  } finally {
    await f.cleanup();
  }
});
