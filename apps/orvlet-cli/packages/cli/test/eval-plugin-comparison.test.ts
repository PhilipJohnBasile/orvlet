// specs/evaluations.md, "Baseline comparison with an already-local plugin".
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createInstalledPluginEvaluationSnapshot, discoverNodePluginsSync, getPluginDataDir } from "@orvlet/adapters/plugins";
import { createEvaluationPluginSnapshot, evaluationPluginComparisonProfileError, requirePreparedPluginArgs } from "../src/eval-plugin-comparison.ts";
import { runEvalCommand } from "../src/eval-command.ts";

async function fixture(t: test.TestContext, id = "review@fixture-market") {
  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-compare-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storageRoot = join(root, "original-plugins");
  const source = join(root, "source");
  const [name, marketplace] = id.split("@");
  await mkdir(join(source, ".orvlet-plugin"), { recursive: true });
  await mkdir(join(source, "skills", "review"), { recursive: true });
  await writeFile(join(source, ".orvlet-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
  await writeFile(join(source, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Compare changes\n---\nUse the fixture guidance.\n");
  await chmod(join(source, "skills", "review", "SKILL.md"), 0o444);
  await mkdir(join(source, "commands"));
  await mkdir(join(source, "agents"));
  await writeFile(join(source, "commands", "review.md"), "---\nname: review-command\ndescription: Review fixture command\n---\nUse the fixture command.\n");
  await writeFile(join(source, "agents", "review-agent.md"), "---\nname: review-agent\ndescription: Review fixture agent\n---\nReview the fixture.\n");
  await mkdir(storageRoot);
  const record = { id, name, marketplace, version: "1.0.0", installPath: source, installedAt: "2026-10-04T00:00:00.000Z", scope: "user" };
  const installedPath = join(storageRoot, "installed_plugins.json");
  await writeFile(installedPath, JSON.stringify({ version: 1, plugins: [record] }));
  const data = getPluginDataDir(storageRoot, id);
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "notes.txt"), "owned initial data\n");
  return { root, id, storageRoot, source, record, installedPath, data };
}

test("public installed owner keeps original ID, byte modes, options and matching isolated data; baseline truly has no target", async (t) => {
  const f = await fixture(t);
  const originalRecord = await readFile(f.installedPath);
  const snapshot = await createInstalledPluginEvaluationSnapshot({ pluginId: f.id, storageRoot: f.storageRoot });
  t.after(() => snapshot.dispose());
  assert.equal(snapshot.id, f.id);
  assert.match(snapshot.sourceHash, /^[a-f0-9]{64}$/u);
  const treatment = await snapshot.materialize("treatment");
  const baseline = await snapshot.materialize("baseline");
  assert.notEqual(treatment.storageRoot, baseline.storageRoot);
  const config = { enabled: true, dirs: [], enabledPlugins: { [f.id]: true }, options: { [f.id]: { style: "careful", limit: 3 } }, extraKnownMarketplaces: {}, suppressedBuiltins: [] };
  const load = (storageRoot: string) => discoverNodePluginsSync({ config, storageRoot, workingDirectory: f.root, env: {} });
  const target = load(treatment.pluginStorageRoot).plugins.find((entry) => entry.id === f.id)!;
  assert.equal(target.source, "cache");
  assert.equal(target.enabled, true);
  assert.deepEqual(target.configuredOptions, { style: "careful", limit: 3 });
  assert.equal(target.skillCount, 1);
  assert.ok(target.commandRootCount > 0);
  assert.ok(target.components.some((group) => group.kind === "agent" && group.items.length > 0));
  assert.equal(target.dataPath, getPluginDataDir(treatment.pluginStorageRoot, f.id));
  assert.equal(load(baseline.pluginStorageRoot).plugins.some((entry) => entry.id === f.id), false);
  const copiedSkill = join(target.rootPath, "skills", "review", "SKILL.md");
  assert.equal((await lstat(copiedSkill)).mode & 0o777, 0o444);
  assert.deepEqual(await readFile(copiedSkill), await readFile(join(f.source, "skills", "review", "SKILL.md")));
  for (const condition of [treatment, baseline]) {
    assert.equal(await readFile(join(getPluginDataDir(condition.pluginStorageRoot, f.id), "notes.txt"), "utf8"), "owned initial data\n");
  }
  await writeFile(join(target.dataPath, "notes.txt"), "treatment changed privately\n");
  assert.equal(await readFile(join(getPluginDataDir(baseline.pluginStorageRoot, f.id), "notes.txt"), "utf8"), "owned initial data\n");
  assert.equal(await readFile(join(f.data, "notes.txt"), "utf8"), "owned initial data\n");
  assert.deepEqual(await readFile(f.installedPath), originalRecord);
});

test("treatment and non-target installed plugins use frozen source after original mutation, and disposal closes ownership", async (t) => {
  const f = await fixture(t);
  const inline = join(f.root, "inline");
  await mkdir(join(inline, ".orvlet-plugin"), { recursive: true });
  await writeFile(join(inline, ".orvlet-plugin", "plugin.json"), '{"name":"other"}');
  await writeFile(f.installedPath, JSON.stringify({ version: 1, plugins: [f.record, { ...f.record, id: "other@fixture-market", name: "other", installPath: inline }] }));
  const snapshot = await createInstalledPluginEvaluationSnapshot({ pluginId: f.id, storageRoot: f.storageRoot });
  await writeFile(join(f.source, ".orvlet-plugin", "plugin.json"), '{"name":"mutated"}');
  await writeFile(join(inline, ".orvlet-plugin", "plugin.json"), '{"name":"mutated-inline"}');
  const condition = await snapshot.materialize("treatment");
  const config = { enabled: true, dirs: [], enabledPlugins: { [f.id]: true }, options: {}, extraKnownMarketplaces: {}, suppressedBuiltins: [] };
  const result = discoverNodePluginsSync({ config, storageRoot: condition.pluginStorageRoot, workingDirectory: f.root, env: {} });
  assert.ok(result.plugins.some((entry) => entry.id === f.id && entry.source === "cache"));
  assert.ok(result.plugins.some((entry) => entry.name === "other" && entry.source === "cache"));
  assert.equal(result.plugins.some((entry) => entry.name.startsWith("mutated")), false);
  await snapshot.dispose();
  await assert.rejects(lstat(condition.storageRoot), { code: "ENOENT" });
  await assert.rejects(snapshot.materialize("treatment"), /already disposed/u);
});

test("official reseeding, installed dependents, ambiguous ID and symlink closures refuse without original mutation", async (t) => {
  const official = await fixture(t, "review@orvlet-plugins-official");
  await assert.rejects(createInstalledPluginEvaluationSnapshot({ pluginId: official.id, storageRoot: official.storageRoot }), /Builtin plugin comparison/u);
  const f = await fixture(t);
  await writeFile(f.installedPath, JSON.stringify({ version: 1, plugins: [{ ...f.record, dependencies: "invalid" }] }));
  await assert.rejects(createInstalledPluginEvaluationSnapshot({ pluginId: f.id, storageRoot: f.storageRoot }), /dependency records are invalid/u);
  const dependent = { ...f.record, id: "dependent@fixture-market", name: "dependent", dependencies: [f.id] };
  await writeFile(f.installedPath, JSON.stringify({ version: 1, plugins: [f.record, dependent] }));
  await assert.rejects(createInstalledPluginEvaluationSnapshot({ pluginId: f.id, storageRoot: f.storageRoot }), /installed dependents/u);
  await writeFile(f.installedPath, JSON.stringify({ version: 1, plugins: [f.record, f.record] }));
  await assert.rejects(createInstalledPluginEvaluationSnapshot({ pluginId: f.id, storageRoot: f.storageRoot }), /one exact ID/u);
  const empty = await mkdtemp(join(tmpdir(), "orvlet-plugin-compare-none-"));
  t.after(() => rm(empty, { recursive: true, force: true }));
  await assert.rejects(createInstalledPluginEvaluationSnapshot({ pluginId: f.id, storageRoot: empty }), /must be installed locally with one exact ID/u);
  await writeFile(f.installedPath, JSON.stringify({ version: 1, plugins: [f.record] }));
  await symlink(join(f.root, "outside"), join(f.source, "escaping-link"));
  await assert.rejects(createInstalledPluginEvaluationSnapshot({ pluginId: f.id, storageRoot: f.storageRoot }), /symbolic links/u);
  assert.equal(await readFile(join(f.data, "notes.txt"), "utf8"), "owned initial data\n");
});

test("CLI calls only the public owner, refuses incompatible flags before runtime, and cannot build an unprepared agent command", async () => {
  let calls = 0;
  const expected = { id: "review@fixture", sourceHash: "a".repeat(64), prepareWorktree: async () => ["--config", 'storage.dir="owned"'], dispose: async () => undefined };
  const actual = await createEvaluationPluginSnapshot({ bootstrap: { createOrvletPluginEvaluationSnapshot: async (input) => { calls += 1; assert.equal(input.pluginId, expected.id); return expected; } }, pluginId: expected.id, workingDirectory: "/private/owned", env: {} });
  assert.equal(actual, expected); assert.equal(calls, 1);
  assert.throws(() => requirePreparedPluginArgs("unprepared", true, new Map()), /not prepared before agent start/u);
  assert.deepEqual(requirePreparedPluginArgs("ordinary", false, new Map()), []);
  assert.deepEqual(requirePreparedPluginArgs("prepared", true, new Map([["prepared", ["--config", "validated"]]])), ["--config", "validated"]);
  for (const tail of [["--json"], ["--compare-skill", "."], ["--restricted"]]) {
    const errors: string[] = [];
    const ctx = { stdout: { write: () => true }, stderr: { write: (value: string) => { errors.push(value); return true; } } } as never;
    assert.equal(await runEvalCommand(ctx, ["--compare-plugin", expected.id, ...tail], {}), 2);
    assert.match(errors.join(""), /cannot be combined|mutually exclusive|ordinary mode/u);
  }
});


test("plugin profile guard preserves custom-profile and restricted capability refusals without changing skill comparison", () => {
  assert.equal(evaluationPluginComparisonProfileError([{ promptProfile: "full" }], []), null);
  assert.match(evaluationPluginComparisonProfileError([{ promptProfile: "compact" }], [])!, /Full-profile/u);
  assert.match(evaluationPluginComparisonProfileError([{}], [])!, /unknown profiles/u);
  assert.match(evaluationPluginComparisonProfileError([{ promptProfile: "full" }], [{ name: "case", agentProfile: "custom" }])!, /case-specific agent profile/u);
});
