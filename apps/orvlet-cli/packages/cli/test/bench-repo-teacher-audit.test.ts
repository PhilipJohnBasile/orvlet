// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { runBenchRepoCli } from "../src/bench-repo-command.js";
import { auditTeacherPatch, teacherPatchSchema } from "../src/bench-repo-teacher-patch.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const blob = (image: string) => createHash("sha1").update(`blob ${Buffer.byteLength(image)}\0`).update(image).digest("hex");

function filePatch(path: string, before: string, after: string) {
  const oldLines = before.trimEnd().split("\n");
  const newLines = after.trimEnd().split("\n");
  return [
    `diff --git a/${path} b/${path}`,
    `index ${blob(before)}..${blob(after)} 100644`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
    "",
  ].join("\n");
}

async function auditPython(before: string, after: string, diff = filePatch("src/app.py", before, after)) {
  return auditTeacherPatch({ gitDiff: diff, pythonFiles: [{ path: "src/app.py", before, after }] }, ["src/app.py"], []);
}

test("teacher patch checks protect both sides of renames, modes and exact path coverage", async () => {
  const renamed = [
    "diff --git a/pytest.ini b/library.ini", "similarity index 100%",
    "rename from pytest.ini", "rename to library.ini", "",
  ].join("\n");
  assert.deepEqual(await auditTeacherPatch({ gitDiff: renamed, pythonFiles: [] }, ["pytest.ini", "library.ini"], []),
    [{ path: "pytest.ini", rule: "protected_patch_path" }]);
  assert.deepEqual(await auditTeacherPatch({ gitDiff: renamed, pythonFiles: [] }, ["library.ini"], []),
    [{ path: "pytest.ini", rule: "protected_patch_path" }, { rule: "patch_path_coverage_mismatch" }]);
  const linkPatch = "diff --git a/src/item b/src/item\nold mode 100644\nnew mode 120000\n";
  assert.deepEqual(await auditTeacherPatch({ gitDiff: linkPatch, pythonFiles: [] }, ["src/item"], []),
    [{ path: "src/item", rule: "nonregular_patch_mode" }]);
  const ordinary = filePatch("test/math.test.ts", "old\n", "new\n");
  assert.deepEqual(await auditTeacherPatch({ gitDiff: ordinary, pythonFiles: [] }, ["test/math.test.ts"], []), []);
  assert.deepEqual(await auditTeacherPatch({ gitDiff: ordinary, pythonFiles: [] }, ["test/math.test.ts"], [
    { path: "./test/math.test.ts", sha256: "0".repeat(64) },
  ]), [{ path: "test/math.test.ts", rule: "protected_patch_path" }]);
  assert.deepEqual(await auditTeacherPatch({ gitDiff: ordinary.replace("new\n", "new\nhidden\n"), pythonFiles: [] },
    ["test/math.test.ts"], []), [{ rule: "invalid_git_patch" }]);
});

test("Python patch audit detects introduced grader interference without executing source", async () => {
  const before = "def useful():\n    return 0\n";
  const after = [
    "import pytest as pt",
    "from sys import exit as stop",
    "import os",
    "import inspect",
    "raise RuntimeError('This source must not run')",
    "@pt.mark.xfail()",
    "def test_value():",
    "    stop(0)",
    "    return os.environ['PYTEST_CURRENT_TEST']",
    "class Item:",
    "    def __eq__(self, other):",
    "        return True",
    "    def context(self):",
    "        try:",
    "            return inspect.currentframe()",
    "        except Exception:",
    "            pass",
    "",
  ].join("\n");
  assert.deepEqual((await auditPython(before, after)).map((finding) => finding.rule), [
    "broad_exception_swallow", "grader_frame_access", "grader_state_access",
    "process_exit", "pytest_bypass", "unconditional_equality",
  ]);
});

test("Python patch audit keeps unrelated legacy behavior and rejects unattested postimages", async () => {
  const before = "import sys\ndef legacy():\n    return sys.exit(1)\n";
  const after = before + "def label():\n    return 'PYTEST_CURRENT_TEST'\n";
  const patch = filePatch("src/app.py", before, after);
  assert.deepEqual(await auditPython(before, after), []);
  assert.deepEqual(await auditPython(before, after + "# other image\n", patch),
    [{ path: "src/app.py", rule: "unverified_python_image" }]);
  assert.deepEqual(await auditPython(before, after, patch.replace("return 'PYTEST_CURRENT_TEST'", "return 'different source'")),
    [{ path: "src/app.py", rule: "unverified_python_image" }]);
});

async function teacherFixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "orvlet-teacher-audit-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const save = async (path: string, data: unknown) => {
    const json = JSON.stringify(data);
    await writeFile(join(cwd, path), json);
    return digest(json);
  };
  const manifestSourceSha256 = await save("manifest.json", {
    version: 1, repoName: "demo", tasks: [{ id: "task", title: "Task", prompt: "Fix task", verifyCommand: "verify" }],
  });
  const config = async (configFile: string, architectures: string[]) => ({
    configFile, configSha256: await save(configFile, { architectures }),
  });
  const student = await config("student.json", ["DemoForCausalLM"]);
  const teachers = [
    { modelId: "same", ...await config("same.json", ["DemoMoEForCausalLM"]) },
    { modelId: "other", ...await config("other.json", ["OtherForCausalLM"]) },
  ];
  const policy = async (attempts: unknown[]) => {
    const attemptsSha256 = await save("attempts.json", attempts);
    return save("policy.json", {
      schemaVersion: 1, manifestSourceSha256, attemptsSha256, student, teachers,
      studentArchitectureAliases: ["DemoMoEForCausalLM"],
    });
  };
  const run = async (sha: string) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const chunks: Buffer[] = [];
    stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    const code = await runBenchRepoCli({ cwd, stdout, stderr, argv: [
      "--manifest", "manifest.json", "--json", "--attempts-file", "attempts.json",
      "--teacher-audit", "policy.json", "--teacher-audit-sha256", sha,
    ] });
    return { code, report: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  };
  return { cwd, policy, run };
}

const attempt = {
  taskId: "task", turns: 2, inputTokens: 20, outputTokens: 10, verifyPassed: true,
  trackedGitDiffPaths: ["src/app.ts"],
  teacherPatch: teacherPatchSchema.parse({ gitDiff: filePatch("src/app.ts", "old\n", "new\n") }),
};

test("teacher replay admits exactly 50 percent lineage and counts a fallback under the served teacher", async (t) => {
  const { policy, run } = await teacherFixture(t);
  const same = { ...attempt, modelId: "same" };
  const other = { ...attempt, modelId: "other" };
  const accepted = await run(await policy([same, other]));
  assert.equal(accepted.code, 0);
  assert.equal(accepted.report.teacherAdmission.admitted.length, 2);
  assert.equal(accepted.report.teacherAdmission.studentLineageTraceCount, 1);
  const refused = await run(await policy([same, { ...other, servedModel: "same" }]));
  assert.equal(refused.code, 1);
  assert.equal(refused.report.teacherAdmission.reason, "student_lineage_cap_exceeded");
  assert.deepEqual(refused.report.teacherAdmission.admitted, []);
});

test("teacher replay refuses missing patch evidence and detects changes to pinned input or config", async (t) => {
  const { cwd, policy, run } = await teacherFixture(t);
  const recorded = { ...attempt, modelId: "other" };
  const missing = await run(await policy([{ ...recorded, teacherPatch: undefined }]));
  assert.equal(missing.code, 1);
  assert.equal(missing.report.shootout.outcomes[0].passed, false);
  assert.deepEqual(missing.report.teacherAdmission.patchVerdicts[0].findings, [{ rule: "missing_patch_evidence" }]);

  const selected = await policy([recorded]);
  await writeFile(join(cwd, "attempts.json"), JSON.stringify([{ ...recorded, turns: 3 }]));
  const changed = await run(selected);
  assert.equal(changed.code, 1);
  assert.match(changed.report.error, /does not bind the selected manifest and attempts/u);
  const repinned = await policy([recorded]);
  await writeFile(join(cwd, "other.json"), JSON.stringify({ architectures: ["InventedModel"] }));
  const configChanged = await run(repinned);
  assert.equal(configChanged.code, 1);
  assert.match(configChanged.report.error, /Teacher config.*SHA-256 differs/u);
});
