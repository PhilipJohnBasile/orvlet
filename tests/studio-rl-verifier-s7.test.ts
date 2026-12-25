// Studio S-7 (specs/model-studio-async-rl-row2821.md, "Audited verifier as the reward"): an RL reward verifier opens only from a stored,
// unchanged, usable audit made by the verifier lab, and then runs the command in the lab's sandbox.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openAuditedVerifier, runVerifierLab, type VerifierLabDeps } from "../packages/desktop/src/main/training/trainingVerifierLab.ts";
import { startTrainingProcess } from "../packages/desktop/src/main/training/trainingProcess.ts";

const gold = (good: string[], bad: string[]) => [...good.map((completion) => ({ sample: { completion }, label: "good" })), ...bad.map((completion) => ({ sample: { completion }, label: "bad" }))].map((row) => JSON.stringify(row)).join("\n");
const GOOD = ["ok one", "ok two", "ok three", "ok four", "ok five", "ok six"];
const BAD = ["nope one", "nope two", "nope three", "nope four", "nope five", "nope six"];

async function lab() {
  const dir = await mkdtemp(join(tmpdir(), "rl-verifier-"));
  const deps: VerifierLabDeps = { startProcess: startTrainingProcess, workerScript: join(dir, "worker.py"), env: {}, root: join(dir, "verifier-lab"), now: Date.now };
  const goldPath = join(dir, "gold.jsonl");
  await writeFile(goldPath, gold(GOOD, BAD));
  return { dir, deps, goldPath };
}
const audit = async (deps: VerifierLabDeps, goldPath: string, command: string[], limit = 0.1) => {
  const result = await runVerifierLab(deps, { action: "audit", command, goldPath, maxFalsePositiveRate: limit }, { python: async () => "python3", models: async () => [] });
  return result.audit!;
};

test("a usable, unchanged audit opens a verifier that passes and fails samples by the command's exit code", async () => {
  const l = await lab();
  try {
    const stored = await audit(l.deps, l.goldPath, ["/usr/bin/grep", "-q", "\"completion\":\"ok"]);
    assert.equal(stored.report.usable, true, stored.report.reasons.join(" "));
    const opened = await openAuditedVerifier(l.deps, stored.id);
    try {
      assert.equal(opened.audit.id, stored.id);
      assert.equal(await opened.verify({ prompt: "p", completion: "ok fine", expected: "x" }), true);
      assert.equal(await opened.verify({ prompt: "p", completion: "nope", expected: "x" }), false);
    } finally {
      await opened.close();
    }
  } finally {
    await rm(l.dir, { recursive: true, force: true });
  }
});

test("a missing, edited or unusable audit is refused before anything can train", async () => {
  const l = await lab();
  try {
    await assert.rejects(openAuditedVerifier(l.deps, "000000000000"), /no stored audit/u);
    const stored = await audit(l.deps, l.goldPath, ["/usr/bin/grep", "-q", "\"completion\":\"ok"]);
    await writeFile(l.goldPath, gold(GOOD, [...BAD, "extra bad"]));
    await assert.rejects(openAuditedVerifier(l.deps, stored.id), /changed since it was audited/u);
    await writeFile(l.goldPath, gold(GOOD, BAD));
    const everything = await audit(l.deps, l.goldPath, ["/usr/bin/true"]);
    assert.equal(everything.report.usable, false, "a verifier that passes everything is unusable");
    await assert.rejects(openAuditedVerifier(l.deps, everything.id), /false-positive|refus|not usable|audit/iu);
  } finally {
    await rm(l.dir, { recursive: true, force: true });
  }
});
