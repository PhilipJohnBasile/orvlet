// Row 1969 (specs/test-independence-mutation.md): same-task test+implementation writes are flagged and a
// scratch-copy mutation pass reports surviving mutants without touching the working tree.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runMutationPass } from "../src/session/mutationPass.js";
import { detectSelfWrittenTests } from "../src/session/testIndependence.js";
import {
  applyGuardMutant,
  enumerateGuardMutants,
  enumerateMutations,
  evaluateTwoStageCandidate,
  runGuardMutationAudit,
  sha256Hex,
  verifyOracleControls,
} from "../src/session/testMutators.js";

const MATH = `export function isAdult(age) {\n  return age >= 18;\n}\nexport function add(a, b) {\n  return a + b;\n}\n`;
const WEAK = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add, isAdult } from "../src/math.js";\ntest("weak", () => {\n  assert.equal(add(1, 1), 2);\n  assert.equal(isAdult(40) || true, true);\n});\n`;
const STRONG = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add, isAdult } from "../src/math.js";\ntest("strong", () => {\n  assert.equal(add(1, 1), 2);\n  assert.equal(isAdult(18), true);\n  assert.equal(isAdult(17), false);\n});\n`;

async function fixture(testSource: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "orvlet-fixture-"));
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "test"));
  await writeFile(path.join(root, "package.json"), '{"type":"module"}');
  await writeFile(path.join(root, "src/math.js"), MATH);
  await writeFile(path.join(root, "test/math.test.js"), testSource);
  return root;
}

async function digest(root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const entry of (await readdir(root, { recursive: true })).sort()) {
    try {
      hash.update(entry).update(await readFile(path.join(root, entry)));
    } catch {
      hash.update(entry);
    }
  }
  return hash.digest("hex");
}

const command = ["node", "--test", "test/math.test.js"] as const;

test("flags a task that wrote implementation and covering tests", () => {
  const snap = (p: string, c: string) => ({ path: p, beforeContent: null, afterContent: c, writeCount: 1 });
  const flags = detectSelfWrittenTests([
    { turnIndex: 0, snapshots: [snap("src/math.js", MATH)] },
    { turnIndex: 1, snapshots: [snap("test/math.test.js", STRONG), snap("src/other.js", "x")] },
  ] as never);
  assert.deepEqual(flags, [{ test: "test/math.test.js", source: "src/math.js", turnIndex: 1 }]);
  const onlyTest = detectSelfWrittenTests([{ turnIndex: 0, snapshots: [snap("test/math.test.js", STRONG)] }] as never);
  assert.deepEqual(onlyTest, []);
});

test("mutators are deterministic and skip comments", () => {
  const found = enumerateMutations("// a >= 1\nreturn x > 3;\n");
  assert.deepEqual(found, enumerateMutations("// a >= 1\nreturn x > 3;\n"));
  assert.ok(found.every((m) => m.line === 2));
});

test("weak test lets a mutant survive; strong test kills it; tree untouched", async () => {
  const weak = await fixture(WEAK);
  const strong = await fixture(STRONG);
  try {
    const before = await digest(weak);
    const weakResult = await runMutationPass({ root: weak, sources: ["src/math.js"], testCommand: command, timeoutMs: 20_000 });
    assert.equal(weakResult.status, "completed");
    assert.ok(weakResult.survived.some((m) => m.mutator === "flip-comparison" && m.file === "src/math.js"));
    assert.equal(await digest(weak), before);

    const strongResult = await runMutationPass({ root: strong, sources: ["src/math.js"], testCommand: command, timeoutMs: 20_000 });
    assert.equal(strongResult.survived.filter((m) => m.mutator === "flip-comparison").length, 0);
    assert.ok(strongResult.score! > weakResult.score!);
  } finally {
    await rm(weak, { recursive: true, force: true });
    await rm(strong, { recursive: true, force: true });
  }
});

test("failing baseline is reported and bounded mutant count honored", async () => {
  const root = await fixture(STRONG.replace("add(1, 1), 2", "add(1, 1), 3"));
  try {
    assert.equal((await runMutationPass({ root, sources: ["src/math.js"], testCommand: command })).status, "baseline-failed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  const ok = await fixture(WEAK);
  try {
    const result = await runMutationPass({ root: ok, sources: ["src/math.js"], testCommand: command, maxMutants: 2, timeoutMs: 20_000 });
    assert.equal(result.total, 2);
  } finally {
    await rm(ok, { recursive: true, force: true });
  }
});

test("AST unfalsifiable-guard mutator detects exercised vs unfalsifiable guards and restores hash-identically", async () => {
  const source = [
    "export function withdraw(balance, amount) {",
    "  if (amount <= 0) throw new Error('amount must be positive');",
    "  if (balance < amount) throw new Error('insufficient funds');",
    "  return balance - amount;",
    "}",
  ].join("\n");
  const testCode = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { withdraw } from "../src/bank.js";',
    'test("exercises amount guard only", () => {',
    "  assert.equal(withdraw(100, 40), 60);",
    "  assert.throws(() => withdraw(100, 0));",
    "});",
  ].join("\n");

  const root = await mkdtemp(path.join(os.tmpdir(), "orvlet-guard-"));
  try {
    await mkdir(path.join(root, "src"));
    await mkdir(path.join(root, "test"));
    await writeFile(path.join(root, "package.json"), '{"type":"module"}');
    const targetFile = path.join(root, "src/bank.js");
    await writeFile(targetFile, source);
    await writeFile(path.join(root, "test/bank.test.js"), testCode);

    const guards = enumerateGuardMutants(source, "src/bank.js");
    assert.equal(guards.length, 2);
    assert.throws(() => applyGuardMutant(`${source} `, guards[0]!), /hash mismatch/u);

    const report = await runGuardMutationAudit({
      targetFile,
      cwd: root,
      compileCommand: ["node", "--check", "src/bank.js"],
      testCommand: ["node", "--test", "test/bank.test.js"],
      timeoutMs: 20_000,
    });
    assert.equal(report.status, "completed");
    assert.equal(report.total, 2);
    assert.equal(report.killed, 1);
    assert.equal(report.unfalsifiableGuards.length, 1);
    assert.match(report.unfalsifiableGuards[0]!.mutant.original, /insufficient funds/u);
    assert.equal(report.restoredSha256, sha256Hex(source));
    assert.equal(await readFile(targetFile, "utf8"), source);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("two-stage mutation never counts compile errors or timeouts as test kills, and validates oracle controls", async () => {
  const compileErr = await evaluateTwoStageCandidate({
    runCompile: async () => ({ passed: false, timedOut: false, exitCode: 1, detail: "SyntaxError" }),
    runAssert: async () => { throw new Error("stage 2 must not run when stage 1 fails"); },
  });
  assert.equal(compileErr.classification, "compile_error");
  assert.equal(compileErr.countsAsKill, false);

  const timedOut = await evaluateTwoStageCandidate({
    runCompile: async () => ({ passed: true, timedOut: false, exitCode: 0 }),
    runAssert: async () => ({ passed: false, timedOut: true, exitCode: null, detail: "timeout" }),
  });
  assert.equal(timedOut.classification, "timeout");
  assert.equal(timedOut.countsAsKill, false);

  const realKill = await evaluateTwoStageCandidate({
    runCompile: async () => ({ passed: true, timedOut: false, exitCode: 0 }),
    runAssert: async () => ({ passed: false, timedOut: false, exitCode: 1, detail: "AssertionError" }),
  });
  assert.equal(realKill.classification, "killed");
  assert.equal(realKill.countsAsKill, true);

  const oracle = await verifyOracleControls({
    runGold: () => evaluateTwoStageCandidate({ runCompile: async () => ({ passed: true, timedOut: false, exitCode: 0 }), runAssert: async () => ({ passed: true, timedOut: false, exitCode: 0 }) }),
    runNeutralStub: async () => realKill,
    runWrongReturn: async () => realKill,
  });
  assert.equal(oracle.validOracle, true);

  const weakOracle = await verifyOracleControls({
    runGold: () => evaluateTwoStageCandidate({ runCompile: async () => ({ passed: true, timedOut: false, exitCode: 0 }), runAssert: async () => ({ passed: true, timedOut: false, exitCode: 0 }) }),
    runNeutralStub: async () => compileErr,
    runWrongReturn: async () => realKill,
  });
  assert.equal(weakOracle.validOracle, false);
  assert.match(weakOracle.reasons[0]!, /neutral stub/u);
});
