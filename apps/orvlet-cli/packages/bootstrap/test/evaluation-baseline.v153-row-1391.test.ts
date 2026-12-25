// specs/evaluations.md, "Baseline comparison with a local skill": paired conditions use the same
// selected case/model, and only the treatment worktree receives its comparison skill.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { EvaluationCaseEntry } from "@orvlet/shared/evaluations";
import { runEvaluation } from "../src/evals/runner.ts";
import { createOrvletPluginEvaluationSnapshot } from "../src/plugins.ts";
import { parseCliConfigOverrides } from "@orvlet/adapters/config";
import { getPluginDataDir } from "@orvlet/adapters/plugins";

async function tempDir(t: test.TestContext, label: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), `orvlet-eval-baseline-${label}-`));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
}

const COMPARISON_AGENT = `
const fs = require("node:fs");
const withSkill = fs.existsSync(".orvlet/skills/review/SKILL.md");
if (withSkill) fs.writeFileSync("grader.txt", "skill was available");
console.log(JSON.stringify({ type: "model_completed", sessionId: "eval-baseline", payload: { cost: { costUsd: withSkill ? 0.025 : 0.01 } } }));
console.log(JSON.stringify({ type: "result", sessionId: "eval-baseline", response: "done", usage: { inputTokens: 100, outputTokens: withSkill ? 25 : 15 } }));
`;

test("paired evaluation uses one fixture and graders for both conditions, and prepares treatment before the agent", async (t) => {
  const projectRoot = await tempDir(t, "project");
  git(projectRoot, "init", "-q", "-b", "main");
  await writeFile(join(projectRoot, "README.md"), "fixture\n");
  git(projectRoot, "add", "README.md");
  git(projectRoot, "commit", "-q", "-m", "fixture");
  const fixture = git(projectRoot, "rev-parse", "HEAD");
  const storageRoot = await tempDir(t, "storage");
  const cases: EvaluationCaseEntry[] = [
    {
      name: "review-skill",
      file: "evals/review-skill.yaml",
      prompt: "Use the review skill.",
      fixture,
      timeout: 10,
      assertions: [{ type: "fileContains", path: "grader.txt", text: "skill was available" }],
    },
  ];
  const models = [{ id: "local/fake", local: true }];
  const storage = join(storageRoot, "eval-storage");
  const run = async (runId: string, withSkill: boolean) =>
    await runEvaluation({
      projectRoot,
      cases,
      models,
      parallel: false,
      storageRoot: storage,
      runId,
      buildAgentCommand: () => ({ file: process.execPath, args: ["-e", COMPARISON_AGENT] }),
      ...(withSkill
        ? {
            prepareWorktree: async ({ cwd }: { cwd: string }) => {
              const skillDirectory = join(cwd, ".orvlet", "skills", "review");
              await mkdir(skillDirectory, { recursive: true });
              await writeFile(join(skillDirectory, "SKILL.md"), "---\nname: review\ndescription: Review changes\n---\nUse review guidance.\n");
            },
          }
        : {}),
    });

  const treatment = await run("comparison_with", true);
  const baseline = await run("comparison_base", false);
  const treatmentResult = treatment.results[0]!;
  const baselineResult = baseline.results[0]!;
  assert.deepEqual(
    [treatmentResult.caseName, treatmentResult.model],
    [baselineResult.caseName, baselineResult.model],
  );
  assert.equal(treatmentResult.status, "passed");
  assert.equal(baselineResult.status, "failed");
  assert.equal(treatmentResult.costUsd, 0.025);
  assert.equal(baselineResult.costUsd, 0.01);
  assert.equal(treatmentResult.totalTokens, 125);
  assert.equal(baselineResult.totalTokens, 115);
  assert.match(await readFile(treatmentResult.transcriptPath!, "utf8"), /eval-baseline/u);
  assert.equal(git(projectRoot, "rev-parse", "HEAD"), fixture, "both runs leave the source fixture unchanged");
  assert.equal(git(projectRoot, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
});


async function pluginPairFixture(t: test.TestContext) {
  const root = await tempDir(t, "plugin-pair");
  const projectRoot = join(root, "project");
  const source = join(root, "installed-source");
  const storage = join(root, "profile");
  const pluginRoot = join(storage, "cli", "plugins");
  const userConfigPath = join(root, "config.json");
  const id = "review@fixture-market";
  await mkdir(projectRoot);
  git(projectRoot, "init", "-q", "-b", "main");
  await writeFile(join(projectRoot, "README.md"), "same fixture\n");
  git(projectRoot, "add", "README.md"); git(projectRoot, "commit", "-q", "-m", "fixture");
  await mkdir(join(source, ".orvlet-plugin"), { recursive: true });
  await mkdir(join(source, "skills", "review"), { recursive: true });
  await writeFile(join(source, ".orvlet-plugin", "plugin.json"), '{"name":"review","version":"1.0.0"}');
  await writeFile(join(source, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review fixture\n---\nUse the fixture guidance.\n");
  await mkdir(join(source, "commands"));
  await mkdir(join(source, "agents"));
  await writeFile(join(source, "commands", "review.md"), "---\nname: review-command\ndescription: Review fixture command\n---\nUse the fixture command.\n");
  await writeFile(join(source, "agents", "review-agent.md"), "---\nname: review-agent\ndescription: Review fixture agent\n---\nReview the fixture.\n");
  await mkdir(pluginRoot, { recursive: true });
  await writeFile(join(pluginRoot, "installed_plugins.json"), JSON.stringify({ version: 1, plugins: [{ id, name: "review", marketplace: "fixture-market", version: "1.0.0", installPath: source, installedAt: "2026-10-04T00:00:00Z", scope: "user" }] }));
  await mkdir(getPluginDataDir(pluginRoot, id), { recursive: true });
  await writeFile(join(getPluginDataDir(pluginRoot, id), "notes.txt"), "original data\n");
  await writeFile(userConfigPath, JSON.stringify({ storage: { dir: storage }, plugins: { enabled: true, enabledPlugins: { [id]: true }, options: { [id]: { style: "careful" } } } }));
  const tsconfig = process.env.TSX_TSCONFIG_PATH;
  const env = { ...process.env, ...(tsconfig ? { TSX_TSCONFIG_PATH: resolve(tsconfig) } : {}), ORVLET_DATA_BASE_DIR: root, ORVLET_STORAGE_DIR: storage, ORVLET_MANAGED_REQUIREMENTS_FILE: join(root, "absent-policy.json") };
  const options = { pluginId: id, workingDirectory: projectRoot, env, userConfigPath, skipProjectConfig: true };
  return { root, projectRoot, source, storage, pluginRoot, id, options };
}

const PLUGIN_COMPARISON_AGENT = `
const { join } = await import("node:path");
const fs = await import("node:fs");
const { discoverNodePluginsSync, getPluginDataDir } = await import(process.argv[1]);
const { parseCliConfigOverrides } = await import(process.argv[2]);
const assignments = JSON.parse(process.env.ORVLET_EVAL_TEST_ASSIGNMENTS);
const patch = parseCliConfigOverrides({ assignments });
const storageRoot = join(patch.storage.dir, "cli", "plugins");
const result = discoverNodePluginsSync({ config: patch.plugins, storageRoot, workingDirectory: process.cwd(), env: process.env });
const target = result.plugins.find(plugin => plugin.id === "review@fixture-market");
const notes = fs.readFileSync(join(getPluginDataDir(storageRoot, "review@fixture-market"), "notes.txt"), "utf8");
if (target?.enabled && target.source === "cache" && target.configuredOptions.style === "careful" && target.skillCount === 1 && target.commandRootCount > 0 && target.components.some(group => group.kind === "agent" && group.items.length > 0)) fs.writeFileSync("grader.txt", "plugin was available");
console.log(JSON.stringify({ type: "result", sessionId: "eval-plugin-pair", response: JSON.stringify({ id: target?.id ?? null, source: target?.source ?? null, notes, prompt: process.env.ORVLET_EVAL_TEST_PROMPT }), usage: { inputTokens: 100, outputTokens: target ? 25 : 15 } }));
`;

test("whole-plugin pair exercises normal public loader in the child with identical fixture, prompt, options and data, with no installed target in baseline", async (t) => {
  const f = await pluginPairFixture(t);
  const originalRecords = await readFile(join(f.pluginRoot, "installed_plugins.json"));
  const snapshot = await createOrvletPluginEvaluationSnapshot(f.options);
  t.after(() => snapshot.dispose());
  const fixture = git(f.projectRoot, "rev-parse", "HEAD");
  const cases: EvaluationCaseEntry[] = [{ name: "review-plugin", file: "evals/review-plugin.yaml", prompt: "Use the review plugin.", fixture, timeout: 10, mode: "edit", assertions: [{ type: "fileContains", path: "grader.txt", text: "plugin was available" }] }];
  const models = [{ id: "local/fake", local: true }];
  const commands: { prompt: string; model: string; mode: string; condition: string }[] = [];
  const ownedRoots: string[] = [];
  const run = async (condition: "baseline" | "treatment") => {
    const prepared = new Map<string, readonly string[]>();
    return runEvaluation({
      projectRoot: f.projectRoot, cases, models, parallel: false, storageRoot: join(f.root, "eval-results"), runId: `plugin_${condition}`,
      env: f.options.env,
      prepareWorktree: async ({ cwd }) => {
        const args = await snapshot.prepareWorktree(cwd, condition);
        prepared.set(cwd, args);
        const assignments = args.filter((_, index) => index % 2 === 1);
        const patch = parseCliConfigOverrides({ assignments })!;
        ownedRoots.push(patch.storage!.dir!);
        assert.ok(patch.storage!.sessionDbPath!.startsWith(patch.storage!.dir!));
      },
      buildAgentCommand: ({ evaluationCase, model, cwd }) => {
        assert.equal(evaluationCase, cases[0]); assert.equal(model, models[0]);
        const args = prepared.get(cwd); assert.ok(args, "owner prepares and validates configuration before child start");
        commands.push({ prompt: evaluationCase.prompt, model: model.id, mode: evaluationCase.mode!, condition });
        return { file: process.execPath, args: ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", PLUGIN_COMPARISON_AGENT, import.meta.resolve("@orvlet/adapters/plugins"), import.meta.resolve("@orvlet/adapters/config")], env: { ...f.options.env, ORVLET_EVAL_TEST_ASSIGNMENTS: JSON.stringify(args.filter((_, index) => index % 2 === 1)), ORVLET_EVAL_TEST_PROMPT: evaluationCase.prompt } };
      },
    });
  };
  const treatment = await run("treatment"); const baseline = await run("baseline");
  assert.equal(treatment.results[0]!.status, "passed", JSON.stringify(treatment.results[0])); assert.equal(baseline.results[0]!.status, "failed", JSON.stringify(baseline.results[0]));
  assert.equal(treatment.results[0]!.totalTokens, 125); assert.equal(baseline.results[0]!.totalTokens, 115);
  assert.equal(treatment.results[0]!.costUsd, null); assert.equal(baseline.results[0]!.costUsd, null);
  assert.equal(commands.length, 2); assert.equal(commands[0]!.prompt, commands[1]!.prompt); assert.equal(commands[0]!.model, commands[1]!.model); assert.equal(commands[0]!.mode, commands[1]!.mode);
  assert.notEqual(ownedRoots[0], ownedRoots[1]);
  const after = await readFile(join(f.pluginRoot, "installed_plugins.json")); assert.deepEqual(after, originalRecords);
  assert.equal(await readFile(join(getPluginDataDir(f.pluginRoot, f.id), "notes.txt"), "utf8"), "original data\n");
  assert.equal(git(f.projectRoot, "rev-parse", "HEAD"), fixture);
  assert.equal(git(f.projectRoot, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
});

test("normal selected hook, MCP and LSP branches refuse before any evaluator agent starts", async (t) => {
  for (const kind of ["hook", "mcp", "lsp"] as const) {
    const f = await pluginPairFixture(t);
    if (kind === "hook") {
      await mkdir(join(f.source, "hooks"));
      await writeFile(join(f.source, "hooks", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node must-not-run.js" }] }] } }));
    } else if (kind === "mcp") await writeFile(join(f.source, ".mcp.json"), JSON.stringify({ mcpServers: { fixture: { command: "node", args: ["must-not-run.js"] } } }));
    else await writeFile(join(f.source, ".lsp.json"), JSON.stringify({ fixture: { command: "must-not-run" } }));
    const before = await readFile(join(f.pluginRoot, "installed_plugins.json"));
    let agentStarts = 0;
    await assert.rejects(async () => {
      const snapshot = await createOrvletPluginEvaluationSnapshot(f.options);
      try { agentStarts += 1; } finally { await snapshot.dispose(); }
    }, /does not support selected hooks, MCP, LSP/u);
    assert.equal(agentStarts, 0); assert.deepEqual(await readFile(join(f.pluginRoot, "installed_plugins.json")), before);
  }
});

test("an aborted prepared plugin case remains cancelled and removes its Git worktree without changing original profile data", async (t) => {
  const f = await pluginPairFixture(t);
  const snapshot = await createOrvletPluginEvaluationSnapshot(f.options);
  t.after(() => snapshot.dispose());
  const signal = new AbortController();
  let ownedStorage: string | undefined;
  let commands = 0;
  const outcome = await runEvaluation({ projectRoot: f.projectRoot, cases: [{ name: "cancel-plugin", file: "evals/cancel.yaml", prompt: "Cancel this case.", fixture: git(f.projectRoot, "rev-parse", "HEAD"), timeout: 10, assertions: [{ type: "fileContains", path: "never.txt", text: "never" }] }], models: [{ id: "local/fake", local: true }], parallel: false, storageRoot: join(f.root, "eval-cancel"), signal: signal.signal,
    prepareWorktree: async ({ cwd }) => {
      const args = await snapshot.prepareWorktree(cwd, "treatment");
      ownedStorage = parseCliConfigOverrides({ assignments: args.filter((_, index) => index % 2 === 1) })!.storage!.dir!;
      signal.abort();
    },
    buildAgentCommand: () => { commands += 1; return { file: process.execPath, args: ["-e", "require('node:fs').writeFileSync('never.txt','never')"] }; },
  });
  assert.equal(outcome.cancelled, true); assert.equal(outcome.results[0]!.status, "cancelled");
  assert.ok(ownedStorage); assert.ok(commands <= 1);
  assert.equal(git(f.projectRoot, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
  assert.equal(await readFile(join(getPluginDataDir(f.pluginRoot, f.id), "notes.txt"), "utf8"), "original data\n");
  await snapshot.dispose();
  await assert.rejects(readFile(join(ownedStorage!, "cli", "plugins", "installed_plugins.json")), { code: "ENOENT" });
});


test("configured inline roots are refused before agent start because public config overrides union directory lists", async (t) => {
  const f = await pluginPairFixture(t);
  const config = JSON.parse(await readFile(f.options.userConfigPath, "utf8"));
  config.plugins.dirs = [f.source];
  await writeFile(f.options.userConfigPath, JSON.stringify(config));
  const records = await readFile(join(f.pluginRoot, "installed_plugins.json"));
  await assert.rejects(createOrvletPluginEvaluationSnapshot(f.options), /existing configuration owner merges directory lists/u);
  assert.deepEqual(await readFile(join(f.pluginRoot, "installed_plugins.json")), records);
});
