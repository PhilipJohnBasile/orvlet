// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/security-workflow-scan.test.ts
// specs/security-workflows.md security_compare and specs/security-scan.md "Scoped SECURITY.md" and
// "False-positive feedback" (row 1929).
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { SecurityBaselineFile, SecurityCompareOutput, SecurityScanOutput } from "@orvlet/contracts";
import { globToRegExp, parseSecurityGuidance } from "../src/tool/security-scan/scoped-guidance.ts";
import { EVAL, SQL, TLS, git, withRepository } from "./security-workflow-support.ts";

const BASELINE = ".orvlet/security-baseline.json";

test("a SECURITY.md parser only reads orvlet-scan directives", () => {
  const parsed = parseSecurityGuidance(
    [
      "# Security",
      "We ignore-rule everything in prose.",
      "- orvlet-scan: ignore-rule code.sql-string-building",
      "orvlet-scan: ignore-path legacy/**",
      "* orvlet-scan: severity code.js-eval=low",
      "- orvlet-scan: severity code.js-eval=banana",
      "- orvlet-scan: focus secret.",
      "- orvlet-scan: guidance Payment code lives here; review SQL by hand.",
    ].join("\n"),
  );
  assert.deepEqual(parsed.ignoreRules, ["code.sql-string-building"]);
  assert.deepEqual(parsed.ignorePaths, ["legacy/**"]);
  assert.deepEqual([...parsed.severity], [["code.js-eval", "low"]]);
  assert.deepEqual(parsed.focus, ["secret."]);
  assert.equal(parsed.guidance.length, 1);
  assert.equal(globToRegExp("legacy/**").test("legacy/a/b.ts"), true);
  assert.equal(globToRegExp("*.test.ts").test("a/b.test.ts"), false);
  assert.equal(globToRegExp("**/*.test.ts").test("a/b.test.ts"), true);
});

test("scoped SECURITY.md files steer the scan: ignored rules, ignored paths, severity and guidance", async () => {
  await withRepository(async (repo) => {
    await mkdir(join(repo.root, "services", "billing"), { recursive: true });
    await mkdir(join(repo.root, "services", "legacy"), { recursive: true });
    await writeFile(join(repo.root, "services", "billing", "q.ts"), SQL);
    await writeFile(join(repo.root, "services", "billing", "e.ts"), EVAL);
    await writeFile(join(repo.root, "services", "legacy", "t.ts"), TLS);
    await writeFile(join(repo.root, "services", "t.ts"), TLS);
    const plain = (await repo.call("security_scan", {})).output as SecurityScanOutput;
    const rules = (output: SecurityScanOutput) => output.findings.map((finding) => `${finding.file} ${finding.rule}`).sort();
    assert.deepEqual(rules(plain), [
      "services/billing/e.ts code.js-eval",
      "services/billing/q.ts code.sql-string-building",
      "services/legacy/t.ts code.tls-verification-disabled",
      "services/t.ts code.tls-verification-disabled",
      "src/a.ts code.js-eval",
    ]);
    assert.equal(plain.steering, undefined);

    // services/SECURITY.md applies below services/ only; billing/SECURITY.md only below billing/.
    await writeFile(
      join(repo.root, "services", "SECURITY.md"),
      "# Services\n- orvlet-scan: ignore-path legacy/**\n- orvlet-scan: guidance TLS is terminated at the gateway; flag it only as low.\n- orvlet-scan: severity code.tls-verification-disabled=low\n",
    );
    await writeFile(join(repo.root, "services", "billing", "SECURITY.md"), "- orvlet-scan: ignore-rule code.sql-string-building\n");
    const steered = (await repo.call("security_scan", {})).output as SecurityScanOutput;
    assert.deepEqual(rules(steered), ["services/billing/e.ts code.js-eval", "services/t.ts code.tls-verification-disabled", "src/a.ts code.js-eval"]);
    assert.equal(steered.findings.find((finding) => finding.file === "services/t.ts")!.severity, "low", "severity directive applied");
    assert.equal(steered.findings.find((finding) => finding.file === "src/a.ts")!.severity, "high", "files outside the scope are not affected");
    assert.deepEqual(steered.steering, {
      files: ["services/SECURITY.md", "services/billing/SECURITY.md"],
      suppressedFindings: 1,
      ignoredFiles: 1,
      adjustedFindings: 1,
      guidance: ["services/SECURITY.md: TLS is terminated at the gateway; flag it only as low."],
    });

    // A focus directive in the root file narrows the scan to its rule family below the root.
    await writeFile(join(repo.root, "SECURITY.md"), "- orvlet-scan: focus code.js-eval\n");
    const focused = (await repo.call("security_scan", {})).output as SecurityScanOutput;
    assert.deepEqual(rules(focused), ["services/billing/e.ts code.js-eval", "src/a.ts code.js-eval"]);
    const text = (await import("../src/tool/handlers/security-scan.ts")).securityScanToolEntry.formatModelContent!(focused) as string;
    assert.match(text, /SECURITY\.md steering \(SECURITY\.md, services\/SECURITY\.md, services\/billing\/SECURITY\.md\)/u);
    assert.match(text, /Guidance services\/SECURITY\.md: TLS is terminated/u);
  });
});

test("false-positive feedback is recorded in the baseline and later scans count it", async () => {
  await withRepository(async (repo) => {
    await writeFile(join(repo.root, "src", "b.ts"), SQL);
    const first = (await repo.call("security_scan", {})).output as SecurityScanOutput;
    const sql = first.findings.find((finding) => finding.rule === "code.sql-string-building")!;
    // The reviewer cannot give this feedback: it is an approved edit of the baseline.
    const denied = await repo.call("security_baseline", { baseline: BASELINE, false_positive: [sql.fingerprint], note: "parameterized by the ORM" }, { mode: "build" });
    assert.equal(denied.success, false);
    assert.equal(denied.requests.length, 1);
    await assert.rejects(readFile(join(repo.root, BASELINE)));
    const recorded = await repo.call("security_baseline", { baseline: BASELINE, false_positive: [sql.fingerprint], note: "parameterized by the ORM" }, { mode: "build", allow: true });
    assert.equal(recorded.success, true, JSON.stringify(recorded));
    const file = JSON.parse(await readFile(join(repo.root, BASELINE), "utf8")) as SecurityBaselineFile;
    const entry = file.findings.find((candidate) => candidate.fingerprint === sql.fingerprint)!;
    assert.deepEqual([entry.status, entry.reason, entry.note], ["dismissed", "false_positive", "parameterized by the ORM"]);
    assert.equal(file.findings.find((candidate) => candidate.rule === "code.js-eval")!.reason, undefined, "other findings are not false positives");

    // A later scan with the baseline: not listed, counted as dismissed and as a false positive.
    const later = (await repo.call("security_scan", { baseline: BASELINE })).output as SecurityScanOutput;
    assert.deepEqual(later.findings, []);
    assert.equal(later.baseline?.dismissed, 1);
    assert.equal(later.baseline?.falsePositive, 1);
    // It survives the finding moving; an unknown fingerprint is refused.
    await writeFile(join(repo.root, "src", "b.ts"), `// moved\n${SQL}`);
    assert.equal(((await repo.call("security_scan", { baseline: BASELINE })).output as SecurityScanOutput).baseline?.falsePositive, 1);
    const unknown = await repo.call("security_baseline", { baseline: BASELINE, false_positive: ["0123456789abcdef:0"] }, { allow: true });
    assert.equal(unknown.success, false);
  });
});

test("security_compare puts two scans side by side: revision against workspace, and a baseline with feedback", async () => {
  await withRepository(async (repo) => {
    // Revision A is the initial commit (eval in src/a.ts). Workspace B fixes it and adds SQL and TLS.
    await writeFile(join(repo.root, "src", "a.ts"), "export const run = (input: string) => JSON.parse(input);\n");
    await writeFile(join(repo.root, "src", "b.ts"), SQL);
    await writeFile(join(repo.root, "src", "t.ts"), TLS);
    const compared = await repo.call("security_compare", { base: { kind: "revision", value: repo.head }, head: { kind: "workspace" } }, { mode: "plan" });
    assert.equal(compared.success, true, JSON.stringify(compared));
    assert.equal(compared.requests.length, 0, "read-only");
    const output = compared.output as SecurityCompareOutput;
    assert.deepEqual(output.onlyInBase.map((entry) => `${entry.file} ${entry.rule}`), ["src/a.ts code.js-eval"], "fixed since the base");
    assert.deepEqual(output.onlyInHead.map((entry) => `${entry.file} ${entry.rule}`).sort(), ["src/b.ts code.sql-string-building", "src/t.ts code.tls-verification-disabled"]);
    assert.equal(output.inBoth, 0);
    assert.match(output.base.label, /^revision [0-9a-f]{12}$/u);
    assert.equal(output.head.label, "workspace now");
    assert.equal(await git(repo.root, "status", "--porcelain", "--", "src/a.ts"), "M src/a.ts", "compare did not touch the working tree");

    // Commit that state, record a baseline there with the SQL finding as a false positive, then compare
    // the baseline (side A) with a changed workspace (side B).
    await git(repo.root, "add", "src");
    await git(repo.root, "commit", "-q", "-m", "second");
    const sql = ((await repo.call("security_scan", {})).output as SecurityScanOutput).findings.find((finding) => finding.rule === "code.sql-string-building")!;
    const recorded = await repo.call("security_baseline", { baseline: BASELINE, false_positive: [sql.fingerprint] }, { allow: true });
    assert.equal(recorded.success, true, JSON.stringify(recorded));
    await writeFile(join(repo.root, "src", "t.ts"), "export const ok = true;\n");
    await writeFile(join(repo.root, "src", "e.ts"), EVAL);
    const second = (await repo.call("security_compare", { base: { kind: "baseline", value: BASELINE }, head: { kind: "workspace" }, feedback: BASELINE })).output as SecurityCompareOutput;
    assert.deepEqual(second.onlyInBase.map((entry) => entry.rule), ["code.tls-verification-disabled"]);
    assert.ok(second.onlyInHead.some((entry) => entry.file === "src/e.ts" && entry.rule === "code.js-eval"));
    assert.deepEqual(second.falsePositives, [sql.fingerprint]);
    assert.equal(second.inBothEntries.find((entry) => entry.fingerprint === sql.fingerprint)?.feedback, "false_positive");
    assert.equal((await repo.call("security_compare", { base: { kind: "revision", value: "nope-not-a-ref" }, head: { kind: "workspace" } })).success, false);
    assert.equal((await repo.call("security_compare", { base: { kind: "baseline" }, head: { kind: "workspace" } })).success, false);
  });
});
