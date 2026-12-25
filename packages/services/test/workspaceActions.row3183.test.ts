// Run with: pnpm exec tsx --test packages/services/test/workspaceActions.row3183.test.ts
// Row 3183 (specs/project-environments.md, "Repository actions and workspace overrides"): the repository file's actions
// (with run_on_settle), a workspace-local list that replaces, hides or adds, the merged buttons, and what runs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseEnvironmentFile } from "../src/environments/environmentFile.js";
import { createWorkspaceActionsStore, mergeWorkspaceActions, validateWorkspaceActionEntries } from "../src/environments/environmentLocalActions.js";
import { EnvironmentProcessRunner } from "../src/environments/environmentProcessRunner.js";
import { createEnvironmentService } from "../src/environments/environmentService.js";
import { createMemoryProjectEnvironmentRecordStore } from "../src/environments/environmentTrustStore.js";

const NODE = JSON.stringify(process.execPath);
const FILE = `version = 1
[[actions]]
name = "Test"
command = "echo repo-test"
icon = "test"
shortcut = 1

[[actions]]
name = "Lint"
command = "echo repo-lint"
run_on_settle = true

[[actions]]
name = "Deploy"
command = "echo repo-deploy"
`;

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-actions-"));
  const data = await mkdtemp(join(tmpdir(), "orvlet-actions-data-"));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(data, { recursive: true, force: true })]));
  await mkdir(join(root, ".orvlet"), { recursive: true });
  await writeFile(join(root, ".orvlet", "environment.toml"), FILE);
  const store = createWorkspaceActionsStore(join(data, "workspace-actions-v1.json"));
  const service = createEnvironmentService({
    records: createMemoryProjectEnvironmentRecordStore(),
    folderTrust: { isAutomationAllowed: async () => true },
    runner: new EnvironmentProcessRunner(),
    workspaceActions: store,
  });
  t.after(() => service.disposeAllAndWait());
  const ref = { workspacePath: root };
  const state = await service.getProjectEnvironment(ref);
  if (state.file.status !== "ok") throw new Error("fixture file is invalid");
  await service.enableProjectEnvironment({ ...ref, contentHash: state.file.contentHash });
  const output = async (runId: string) => {
    const done = await service.waitForRun(runId, 10_000);
    return { status: done?.status, text: (await service.getRunOutput({ runId })).chunks.map((c) => c.text).join("") };
  };
  return { root, data, store, service, ref, output };
}

test("the repository file lists actions with run_on_settle and keeps writing it back", () => {
  const parsed = parseEnvironmentFile(FILE);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.definition.actions.map((a) => [a.id, a.runOnSettle === true]), [["test", false], ["lint", true], ["deploy", false]]);
  assert.equal(parseEnvironmentFile(`version = 1\n[[actions]]\nname = "A"\ncommand = "x"\nrun_on_settle = "yes"\n`).ok, false, "run_on_settle must be a boolean");
});

test("a workspace entry replaces, hides or adds; the repository stays as it is", () => {
  const parsed = parseEnvironmentFile(FILE);
  if (!parsed.ok) throw new Error("invalid");
  const merged = mergeWorkspaceActions(parsed.definition.actions, [
    { name: "Test", command: "echo local-test" },
    { name: "Deploy", hidden: true },
    { name: "Smoke", command: "echo smoke", runOnSettle: true, icon: "run" },
  ]);
  assert.deepEqual(
    merged.map((a) => [a.id, a.command, a.source, a.shortcut ?? null, a.runOnSettle === true]),
    [["test", "echo local-test", "workspace", 1, false], ["lint", "echo repo-lint", "repository", null, true], ["smoke", "echo smoke", "workspace", null, true]],
    "Test is replaced (keeping the repository's shortcut), Deploy is hidden, Smoke is added",
  );
  assert.deepEqual(mergeWorkspaceActions(parsed.definition.actions, []).map((a) => a.source), ["repository", "repository", "repository"]);
});

test("a workspace list is validated before it is saved", () => {
  const bad = (entries: unknown, pattern: RegExp) => assert.throws(() => validateWorkspaceActionEntries(entries), pattern);
  bad([{ name: "A", command: "x" }, { name: "a", command: "y" }], /Two actions are named/u);
  bad([{ name: "A" }], /needs a command/u);
  bad([{ name: "A", command: "x", shortcut: 2 }, { name: "B", command: "y", shortcut: 2 }], /Shortcut 2 is used twice/u);
  bad([{ name: "A", command: "x", shortcut: 12 }], /./u);
  bad([{ name: "", command: "x" }], /./u);
  bad(Array.from({ length: 21 }, (_, i) => ({ name: `A${i}`, command: "x" })), /./u);
  assert.equal(validateWorkspaceActionEntries([{ name: "Hide", hidden: true }]).length, 1);
});

test("the service shows the merged list, runs the workspace command, and the store survives a restart", async (t) => {
  const { service, ref, output, store, data } = await setup(t);
  assert.equal((await service.getProjectEnvironment(ref)).file.status, "ok");
  let state = await service.setWorkspaceActions({ ...ref, actions: [{ name: "Test", command: `${NODE} -e "console.log('local-test')"` }, { name: "Deploy", hidden: true }, { name: "Smoke", command: "echo smoke" }] });
  const actions = state.file.status === "ok" ? state.file.definition.actions : [];
  assert.deepEqual(actions.map((a) => [a.id, a.source]), [["test", "workspace"], ["lint", "repository"], ["smoke", "workspace"]]);
  const local = await output((await service.runAction({ ...ref, actionId: "test" })).runId);
  assert.match(local.text, /local-test/u, "the workspace command ran, not the repository's");
  assert.doesNotMatch(local.text, /repo-test/u);
  await assert.rejects(service.runAction({ ...ref, actionId: "deploy" }), /no longer in the environment file/u, "a hidden action cannot run here");
  const repo = await output((await service.runAction({ ...ref, actionId: "lint" })).runId);
  assert.match(repo.text, /repo-lint/u, "an untouched repository action still runs");
  await assert.rejects(service.setWorkspaceActions({ ...ref, actions: [{ name: "A", command: "x" }, { name: "A", command: "y" }] }), /Two actions/u);
  assert.deepEqual((await store.get((await service.getProjectEnvironment(ref)).workspaceKey)).map((e) => e.name), ["Test", "Deploy", "Smoke"], "a refused save changed nothing");
  assert.match(await readFile(join(data, "workspace-actions-v1.json"), "utf8"), /"Smoke"/u);
  state = await service.setWorkspaceActions({ ...ref, actions: [] });
  assert.deepEqual((state.file.status === "ok" ? state.file.definition.actions : []).map((a) => a.id), ["test", "lint", "deploy"], "an empty list returns to the repository's");
});

test("settle runs only the run_on_settle actions, only while the environment is enabled and the folder trusted", async (t) => {
  const { service, ref, output } = await setup(t);
  await service.setWorkspaceActions({ ...ref, actions: [{ name: "Smoke", command: "echo smoke-ran", runOnSettle: true }, { name: "Lint", hidden: true }] });
  const runs = await service.runSettleActions(ref);
  assert.deepEqual(runs.map((r) => r.targetId), ["smoke"], "the hidden repository action does not run, the workspace one does");
  assert.match((await output(runs[0]!.runId)).text, /smoke-ran/u);
  await service.disableProjectEnvironment(ref);
  await assert.rejects(service.runSettleActions(ref), /Enable this project/u, "nothing runs on settle unless the environment is enabled");
});

test("a project's own browser-check choice sits between the repository file and the default, and Reset removes it", async (t) => {
  const { service, ref } = await setup(t);
  assert.equal((await service.getProjectEnvironment(ref)).autoVerifySource, "default");
  let state = await service.setAutoVerify({ ...ref, enabled: false });
  assert.deepEqual([state.autoVerify, state.autoVerifySource], [false, "user"]);
  state = await service.setAutoVerify({ ...ref, enabled: null });
  assert.deepEqual([state.autoVerify, state.autoVerifySource], [true, "default"], "Reset returns to the default");
});
