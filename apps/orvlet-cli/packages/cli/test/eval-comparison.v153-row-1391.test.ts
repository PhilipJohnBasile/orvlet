// specs/evaluations.md, "Baseline comparison with a local skill".
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import type { EvaluationCaseEntry, EvaluationResult } from "@orvlet/shared/evaluations";
import { createNodeSkillAdapter } from "../../adapters/src/skills/index.ts";
import { runEvalCommand } from "../src/eval-command.ts";
import {
  createEvaluationSkillSnapshot,
  evaluationSkillComparisonProfileError,
  formatEvaluationComparison,
  pinEvaluationFixtures,
} from "../src/eval-comparison.ts";

async function tempDir(t: test.TestContext, label: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), `orvlet-eval-compare-${label}-`));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function lister(homeDirectory: string) {
  const adapter = createNodeSkillAdapter({ homeDirectory });
  return ({ workingDirectory }: { workingDirectory: string }) =>
    adapter.discoverSkills({ workingDirectory });
}

test("comparison refuses JSON protocol output before loading evaluation runtime", async () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const ctx = {
    stdout: { write: (value: string) => { stdout.push(value); return true; } },
    stderr: { write: (value: string) => { stderr.push(value); return true; } },
  } as never;
  const code = await runEvalCommand(ctx, ["--compare-skill", ".", "--json"], {});
  assert.equal(code, 2);
  assert.deepEqual(stdout, []);
  assert.match(stderr.join(""), /cannot be combined with --json/u);
});

test("skill comparison requires a model profile that offers Skill", () => {
  assert.equal(evaluationSkillComparisonProfileError([{ id: "fixture/full", promptProfile: "full" }]), null);
  assert.match(
    evaluationSkillComparisonProfileError([{ id: "fixture/local", promptProfile: "compact" }]) ?? "",
    /Compact and Minimal do not offer the Skill tool/u,
  );
  assert.match(
    evaluationSkillComparisonProfileError([{ id: "fixture/unknown" }]) ?? "",
    /selected profile: unknown/u,
  );
});

test("skill comparison refuses case profiles that can override the prompt profile or hide the selected skill", () => {
  const fullModel = [{ id: "fixture/full", promptProfile: "full" as const }];
  const selectedSkill = "selected-skill";
  for (const [agentProfile, reason] of [
    ["custom:compact", "Compact case profile omits Skill"],
    ["custom:minimal", "Minimal case profile omits Skill"],
    ["custom:full-without-selected-skill", `Full case profile excludes ${selectedSkill} from its skill allowlist`],
  ] as const) {
    const error = evaluationSkillComparisonProfileError(fullModel, [{ name: reason, agentProfile }]);
    assert.match(error ?? "", /does not support the case-specific agentProfile/u, agentProfile);
    assert.match(error ?? "", /override the prompt profile or restrict the Skill tool/u, agentProfile);
  }
});

test("comparison pins each selected fixture ref once for both conditions", async () => {
  const cases: EvaluationCaseEntry[] = [
    { name: "one", file: "evals/one.yaml", prompt: "one", assertions: [], fixture: "main" },
    { name: "two", file: "evals/two.yaml", prompt: "two", assertions: [], fixture: "main" },
    { name: "head", file: "evals/head.yaml", prompt: "head", assertions: [] },
  ];
  const resolved = new Map([["main", "a".repeat(40)], ["HEAD", "b".repeat(40)]]);
  const calls: string[] = [];
  const pinned = await pinEvaluationFixtures("/project", cases, async (_cwd, args) => {
    const ref = args[3]!.replace(/\^\{commit\}$/u, "");
    calls.push(ref);
    return { code: 0, stdout: `${resolved.get(ref)}\n` };
  });
  assert.deepEqual(calls, ["main", "HEAD"]);
  assert.deepEqual(
    "cases" in pinned ? pinned.cases.map((entry) => entry.fixture) : pinned,
    ["a".repeat(40), "a".repeat(40), "b".repeat(40)],
  );
});

async function makeSkill(path: string, name: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: A comparison fixture skill.\n---\nUse it in the treatment run.\n`);
}

test("skill snapshot is local, discoverable only after treatment setup, and refuses an existing baseline skill", async (t) => {
  const root = await tempDir(t, "source");
  const name = `v153-row-1391-${Date.now()}`;
  const sourceDirectory = join(root, "selected-skill");
  await makeSkill(sourceDirectory, name);
  const homeDirectory = join(root, "home");
  await mkdir(homeDirectory);
  const listSkills = lister(homeDirectory);

  const snapshot = await createEvaluationSkillSnapshot({ sourceDirectory, listSkills });
  t.after(() => snapshot.dispose());
  const baseline = await tempDir(t, "baseline");
  const baselineSkills = await listSkills({ workingDirectory: baseline });
  assert.equal(baselineSkills.skills.some((skill) => skill.name === name), false);
  await writeFile(join(sourceDirectory, "SKILL.md"), "---\nname: changed-after-snapshot\ndescription: Changed source.\n---\nChanged later.\n");
  await snapshot.prepareWorktree(baseline);
  const treatmentSkills = await listSkills({ workingDirectory: baseline });
  const treatment = treatmentSkills.skills.find((skill) => skill.name === name);
  assert.ok(treatment);
  assert.equal(
    treatment.path,
    join(baseline, ".orvlet", "skills", basename(sourceDirectory), "SKILL.md"),
  );
  assert.match(await readFile(treatment.path, "utf8"), /Use it in the treatment run/u);
  await snapshot.dispose();

  const duplicate = await tempDir(t, "duplicate");
  await makeSkill(join(duplicate, ".orvlet", "skills", "existing"), "changed-after-snapshot");
  const duplicateSnapshot = await createEvaluationSkillSnapshot({ sourceDirectory, listSkills });
  t.after(() => duplicateSnapshot.dispose());
  await assert.rejects(duplicateSnapshot.prepareWorktree(duplicate), /already available in this fixture's baseline/u);
  await duplicateSnapshot.dispose();
});

test("treatment setup refuses an .orvlet symlink before writing outside its worktree", async (t) => {
  const root = await tempDir(t, "linked-worktree");
  const sourceDirectory = join(root, "source-skill");
  const outside = join(root, "outside");
  const worktree = join(root, "worktree");
  const homeDirectory = join(root, "home");
  await makeSkill(sourceDirectory, "isolated-skill");
  await mkdir(outside);
  await mkdir(worktree);
  await mkdir(homeDirectory);
  const snapshot = await createEvaluationSkillSnapshot({
    sourceDirectory,
    listSkills: lister(homeDirectory),
  });
  t.after(() => snapshot.dispose());
  await symlink(outside, join(worktree, ".orvlet"));
  await assert.rejects(snapshot.prepareWorktree(worktree), /symbolic link/u);
  assert.deepEqual(await readdir(outside), []);
});

test("restricted skill snapshot forwards both config skips to every discovery pass", async (t) => {
  const root = await tempDir(t, "restricted-skill-discovery");
  const sourceDirectory = join(root, "selected-skill");
  await makeSkill(sourceDirectory, "restricted-snapshot-skill");
  const homeDirectory = join(root, "home");
  await mkdir(homeDirectory);
  const discover = lister(homeDirectory);
  const calls: Array<{ skipProjectConfig?: boolean; skipUserConfig?: boolean }> = [];
  const snapshot = await createEvaluationSkillSnapshot({
    sourceDirectory,
    skipProjectConfig: true,
    skipUserConfig: true,
    listSkills: async (options) => {
      calls.push(options);
      return await discover(options);
    },
  });
  t.after(() => snapshot.dispose());
  const worktree = await tempDir(t, "restricted-skill-worktree");
  await snapshot.prepareWorktree(worktree);
  assert.equal(calls.length, 3, "staging, baseline and treatment each discover skills once");
  assert.ok(calls.every((options) => options.skipUserConfig === true && options.skipProjectConfig === true));
});

test("skill snapshots reject symbolic links and unsupported entries", async (t) => {
  const root = await tempDir(t, "unsafe");
  const sourceDirectory = join(root, "unsafe-skill");
  await makeSkill(sourceDirectory, "unsafe-skill");
  await writeFile(join(root, "outside.txt"), "outside\n");
  await symlink(join(root, "outside.txt"), join(sourceDirectory, "link.txt"));
  const homeDirectory = join(root, "home");
  await mkdir(homeDirectory);
  await assert.rejects(
    createEvaluationSkillSnapshot({ sourceDirectory, listSkills: lister(homeDirectory) }),
    /symbolic link/u,
  );
});

test("comparison report shows per-assertion, status and priced cost deltas without treating unknown prices as zero", () => {
  const result = (input: {
    caseName: string;
    status: EvaluationResult["status"];
    costUsd: number | null;
    passed: boolean;
  }): EvaluationResult => ({
    caseName: input.caseName,
    caseFile: "evals/cases.yaml",
    model: "local/fake",
    status: input.status,
    durationMs: 100,
    inputTokens: 100,
    outputTokens: 20,
    totalTokens: 120,
    costUsd: input.costUsd,
    sessionId: null,
    transcriptPath: null,
    assertions: [{ description: "fileContains result.txt", passed: input.passed, ...(!input.passed ? { detail: "The file does not exist." } : {}) }],
  });
  const report = formatEvaluationComparison({
    skillName: "review",
    caseNames: ["case-one", "case-two"],
    models: ["local/fake"],
    baselineResults: [
      result({ caseName: "case-one", status: "failed", costUsd: 0.01, passed: false }),
      result({ caseName: "case-two", status: "passed", costUsd: null, passed: true }),
    ],
    treatmentResults: [
      result({ caseName: "case-one", status: "passed", costUsd: 0.025, passed: true }),
      result({ caseName: "case-two", status: "passed", costUsd: 0.02, passed: true }),
    ],
  });
  assert.match(report, /case-one \/ local\/fake: failed → passed/u);
  assert.match(report, /fileContains result\.txt: fail → pass/u);
  assert.match(report, /\+\$0\.0150/u);
  assert.match(report, /unpriced → \$0\.0200 \(Δ unavailable\)/u);
  assert.match(report, /1\/2 priced pairs/u);
});


test("whole-plugin report identifies its exact source and keeps unknown pricing unknown while skill output retains its label", () => {
  const options = { skillName: "review@fixture", caseNames: ["fixture"], models: ["local/fake"], baselineResults: [], treatmentResults: [] };
  const plugin = formatEvaluationComparison({ ...options, comparisonKind: "plugin", sourceHash: "a".repeat(64) });
  assert.match(plugin, /Plugin comparison: review@fixture/u);
  assert.match(plugin, /Source SHA-256: a{64}/u);
  assert.match(plugin, /baseline known cost: unavailable/u);
  assert.match(plugin, /with-plugin known cost: unavailable/u);
  assert.match(plugin, /paired cost delta: unavailable/u);
  assert.match(formatEvaluationComparison(options), /Skill comparison: review@fixture/u);
  assert.match(formatEvaluationComparison(options), /with-skill known cost: unavailable/u);
});
