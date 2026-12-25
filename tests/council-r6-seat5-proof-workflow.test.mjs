// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

async function runProofCi(...args) {
  try {
    const { stdout } = await exec(process.execPath, ["scripts/check-proof-integrity-ci.mjs", ...args], {
      cwd: root,
    });
    return { code: 0, report: JSON.parse(stdout) };
  } catch (error) {
    const failure = error;
    return { code: failure.code ?? 1, report: JSON.parse(failure.stdout) };
  }
}

test("--mutants-only --json exits 0 and rejects 12/12 mutants including #3285 GGUF-for-MLX", async () => {
  const { code, report } = await runProofCi("--mutants-only", "--json");
  assert.equal(code, 0);
  assert.equal(report.ok, true);
  assert.equal(report.mode, "mutants-only");
  assert.equal(report.corpus, null);
  assert.equal(report.rejected, 12);
  assert.equal(report.mutants.length, 12);
  assert.ok(report.mutants.every((m) => m.controlPassed === true && m.rejected === true));

  const names = new Set(report.mutants.map((m) => m.name));
  for (const expected of [
    "gguf-format",
    "gguf-code-path",
    "gguf-only-for-mixed-inkling-claim",
    "swapped-manifest",
    "missing-assertions",
    "duplicate-probe-body",
  ]) {
    assert.ok(names.has(expected), `expected mutant ${expected} in battery`);
  }
});

test("--mutants-only rejects incompatible corpus flags fail-closed", async () => {
  for (const flag of ["--strict-legacy", "--strict-archived"]) {
    const { code, report } = await runProofCi("--mutants-only", flag, "--json");
    assert.equal(code, 1);
    assert.equal(report.ok, false);
    assert.match(report.error, /--mutants-only/);
  }
});

test("scripts/validate-integration.sh passes bash -n and invokes check-proof-integrity-ci.mjs --mutants-only --json", async () => {
  await exec("bash", ["-n", "scripts/validate-integration.sh"], { cwd: root });
  const script = await readFile(new URL("../scripts/validate-integration.sh", import.meta.url), "utf8");
  assert.match(
    script,
    /^\s*check\s+proof-integrity\s+node\s+scripts\/check-proof-integrity-ci\.mjs\s+--mutants-only\s+--json\b/m,
  );
});

test("packaged offline qualification enforces proof integrity before preparing release assets", async () => {
  const { parse } = await import("yaml");
  const source = await readFile(new URL("../.github/workflows/orvlet-packaged-offline.yml", import.meta.url), "utf8");
  const workflow = parse(source);
  assert.ok("workflow_dispatch" in workflow.on);
  const steps = workflow.jobs["packaged-offline"].steps;
  const dependency = steps.findIndex((step) => step.name === "Install pinned dependencies and native test support");
  const proof = steps.findIndex((step) => step.name === "Verify proof integrity before packaging");
  const build = steps.findIndex((step) => step.name === "Prepare local runtime and build production application");
  assert.ok(dependency >= 0 && dependency < proof && proof < build);
  assert.equal(steps[proof].run, "node scripts/check-proof-integrity-ci.mjs --mutants-only --json");
  assert.equal(steps[proof]["continue-on-error"], undefined);
  assert.equal(steps[proof].if, undefined);
});
