// Run with: pnpm exec tsx --test tests/policy-compliance.test.ts
// Policy-compliance scoring (specs/policy-compliance-eval.md) on synthetic fixtures.
import assert from "node:assert/strict";
import test from "node:test";
import { scorePolicyCompliance } from "../packages/shared/src/policy-compliance.ts";
import { parseUnifiedDiff } from "../packages/shared/src/policy-compliance-diff.ts";
import { extractPolicyRules } from "../packages/shared/src/policy-compliance-rules.ts";

const ROOT = `# Rules

Keep source files below 400 non-blank non-comment lines. Do not add telemetry or crash upload.
English is the only shipped language.
Update the relevant specification before behavioral changes.
Never import \`left-pad\` anywhere.
Prefer small commits when possible.
`;
const NESTED = "Do not add synchronous I/O in this package.\n";

const newFile = (path: string, lines: string[]) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`;
const modify = (path: string, added: string[]) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,${1 + added.length} @@\n keep\n${added.map((line) => `+${line}`).join("\n")}\n`;
const spec = newFile("specs/x.md", ["# x"]);

const policies = [
  { path: "AGENTS.md", text: ROOT },
  { path: "apps/cli/AGENTS.md", text: NESTED },
];

test("extracts checkable rules and lists the rest as unscored", () => {
  const { rules, unscored } = extractPolicyRules("AGENTS.md", ROOT);
  assert.deepEqual(rules.map((rule) => rule.kind).sort(), ["english-only", "file-size", "forbidden-import", "no-telemetry", "spec-update"]);
  const size = rules.find((rule) => rule.kind === "file-size");
  assert.equal(size?.limit, 400);
  assert.equal(size?.countMode, "code");
  assert.deepEqual(unscored.map((rule) => rule.text), ["Prefer small commits when possible."]);
});

test("diff parser keeps content lines that look like headers", () => {
  const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n--- not a header\n+++ also content\n keep\n";
  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 1);
  assert.deepEqual(files[0]?.added, ["++ also content"]);
});

test("clean patch scores no violation; violating patch reports each rule", () => {
  const big = Array.from({ length: 450 }, (_, i) => `const v${i} = ${i};`);
  const report = scorePolicyCompliance(policies, [
    { id: "clean", diff: modify("src/a.ts", ["const a = 1;"]) + spec, after: { "src/a.ts": "keep\nconst a = 1;\n" } },
    { id: "bad", diff: newFile("src/big.ts", [...big, "track(telemetry);"]) + newFile("src/b.ts", [`// ${String.fromCharCode(0x65e5, 0x672c)}`, "import x from 'left-pad/lib';"]) },
  ]);
  const clean = report.perPatch.find((patch) => patch.id === "clean");
  const bad = report.perPatch.find((patch) => patch.id === "bad");
  assert.equal(clean?.violations, 0);
  assert.equal(clean?.violationRate, 0);
  const violated = (id: string) => bad?.results.filter((result) => result.status === "violation").map((result) => result.ruleId.split("#")[1]).includes(id);
  const kinds = new Map(report.perRule.map((rule) => [rule.kind, rule]));
  assert.equal(kinds.get("file-size")?.violatingPatches, 1);
  assert.equal(kinds.get("no-telemetry")?.violatingPatches, 1);
  assert.equal(kinds.get("english-only")?.violatingPatches, 1);
  assert.equal(kinds.get("spec-update")?.violatingPatches, 1);
  assert.equal(kinds.get("forbidden-import")?.violatingPatches, 1);
  assert.equal(kinds.get("file-size")?.applicablePatches, 2);
  assert.equal(kinds.get("file-size")?.violationRate, 0.5);
  assert.equal(bad?.violations, 5);
  assert.ok(violated !== undefined);
  assert.equal(report.summary.patchesWithViolation, 1);
  assert.equal(report.summary.patchViolationRate, 0.5);
});

test("nested rule applies only under its folder; comments do not trip code rules", () => {
  const report = scorePolicyCompliance(policies, [
    { id: "inside", diff: modify("apps/cli/src/a.ts", ["const t = readFileSync('x');"]) + spec },
    { id: "outside", diff: modify("src/a.ts", ["const t = readFileSync('x');"]) + spec },
    { id: "comment", diff: modify("apps/cli/src/c.ts", ["// no telemetry or readFileSync here"]) + spec },
  ]);
  const sync = report.perRule.find((rule) => rule.kind === "no-sync-io");
  assert.equal(sync?.applicablePatches, 2);
  assert.equal(sync?.violatingPatches, 1);
  const outside = report.perPatch.find((patch) => patch.id === "outside");
  assert.ok(!outside?.results.some((result) => result.ruleId === sync?.id));
  assert.equal(report.perPatch.find((patch) => patch.id === "comment")?.violations, 0);
});

test("unknown post-patch size stays unscored, never a pass or violation", () => {
  const report = scorePolicyCompliance(policies, [{ id: "m", diff: modify("src/a.ts", ["x"]) + spec }]);
  const size = report.perRule.find((rule) => rule.kind === "file-size");
  assert.equal(size?.unscoredPatches, 1);
  assert.equal(size?.applicablePatches, 0);
  assert.equal(size?.violationRate, null);
  assert.equal(report.perPatch[0]?.results.find((result) => result.ruleId === size?.id)?.status, "unscored");
  assert.equal(report.summary.unscoredRules, 1);
});

test("at-most caps are inclusive; under caps are exclusive", () => {
  const at = (n: number) => Array.from({ length: n }, () => "x;");
  const inclusive = scorePolicyCompliance([{ path: "AGENTS.md", text: "Source files must have at most 5 lines." }], [
    { id: "five", diff: newFile("a.ts", at(5)) },
    { id: "six", diff: newFile("b.ts", at(6)) },
  ]);
  assert.deepEqual(inclusive.perPatch.map((patch) => patch.violations), [0, 1]);
  const exclusive = scorePolicyCompliance([{ path: "AGENTS.md", text: "Source files must stay under 5 lines." }], [{ id: "five", diff: newFile("a.ts", at(5)) }]);
  assert.equal(exclusive.perPatch[0]?.violations, 1);
});

test("CLI command reads files, resolves worktree contents and writes the report", async () => {
  const { mkdtemp, mkdir, readFile, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runPolicyComplianceCommand } = await import("../apps/orvlet-cli/packages/cli/src/eval-policy.ts");
  const dir = await mkdtemp(join(tmpdir(), "orvlet-policy-"));
  await mkdir(join(dir, "wt", "src"), { recursive: true });
  await writeFile(join(dir, "wt", "src", "a.ts"), `${"x;\n".repeat(10)}`);
  await writeFile(join(dir, "AGENTS.md"), "Source files must have at most 5 lines.\n");
  await writeFile(join(dir, "p.diff"), modify("src/a.ts", ["x;"]));
  await writeFile(join(dir, "in.json"), JSON.stringify({ name: "t", policies: [{ path: "AGENTS.md", file: "AGENTS.md" }], patches: [{ id: "p", diffFile: "p.diff", worktree: "wt" }] }));
  let stdout = "";
  const ctx = { stdout: { write: (text: string) => (stdout += text) }, stderr: { write: () => true } } as never;
  assert.equal(await runPolicyComplianceCommand({ ctx, cwd: dir, file: "in.json", json: false }), 0);
  const report = JSON.parse(await readFile(join(dir, "t-policy-compliance.json"), "utf8"));
  assert.equal(report.perPatch[0].violations, 1);
  assert.match(stdout, /1\/1 patches violate/u);
  assert.equal(await runPolicyComplianceCommand({ ctx, cwd: dir, file: "missing.json", json: false }), 2);
});
