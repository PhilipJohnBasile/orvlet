// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/environmentSetupAssistant.test.ts
// specs/environment-setup-assistant.md (row 1934): inspect a repository with no setup script, propose
// install and test commands, check them in a fresh Git worktree, and save the verified script only
// after the user's approval. Real temporary Git repositories and real processes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { EnvironmentSetupVerification } from "@orvlet/shared";
import { parseEnvironmentFile } from "../src/environments/environmentFile.js";
import { createEnvironmentService } from "../src/environments/environmentService.js";
import { createEnvironmentSetupOperations, environmentFileWithSetup, withEnvironmentSetupOperations } from "../src/environments/environmentSetupOperations.js";
import { inspectProjectForSetup, setupScriptFor, testCommandFor } from "../src/environments/environmentSetupInspect.js";
import { createMemoryProjectEnvironmentRecordStore } from "../src/environments/environmentTrustStore.js";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd })).stdout.trim();

async function tempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), `orvlet-setup-${prefix}-`)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    await mkdir(join(root, relativePath, ".."), { recursive: true });
    await writeFile(join(root, relativePath), content);
  }
}

const NPM_LOCK = JSON.stringify({ name: "demo", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "demo", version: "1.0.0" } } });

/** A committed npm project (no dependencies) plus uncommitted clutter that a fresh worktree must not contain. */
async function npmRepository(t: test.TestContext): Promise<string> {
  const root = await tempDir(t, "repo");
  await writeFiles(root, {
    "package.json": JSON.stringify({ name: "demo", version: "1.0.0", scripts: { test: "node check.js" } }),
    "package-lock.json": NPM_LOCK,
    "check.js": "if (require('fs').existsSync('dirty.txt')) { console.error('dirty file present'); process.exit(1); }\nconsole.log('tests ok');\n",
    ".gitignore": "node_modules\n",
  });
  await git(root, "init", "-q");
  await git(root, "add", ".");
  await git(root, "commit", "-q", "-m", "init");
  await writeFile(join(root, "dirty.txt"), "uncommitted\n");
  return root;
}

function setupService(t: test.TestContext, options: { trusted?: boolean } = {}) {
  const parent = join(tmpdir(), `orvlet-setup-worktrees-${process.pid}-${Math.random().toString(16).slice(2)}`);
  t.after(() => rm(parent, { recursive: true, force: true }));
  const operations = createEnvironmentSetupOperations({
    folderTrust: { isAutomationAllowed: async () => options.trusted !== false },
    worktreeParent: parent,
  });
  return { operations, parent };
}

async function finished(read: () => Promise<EnvironmentSetupVerification | null>): Promise<EnvironmentSetupVerification> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const value = await read();
    if (value && value.status !== "running") return value;
    if (Date.now() > deadline) throw new Error("the check did not finish");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("the inspector proposes install and test commands for the package managers it finds", async (t) => {
  const cases: [string, Record<string, string>, string, string | null][] = [
    ["pnpm", { "package.json": '{"scripts":{"test":"vitest"}}', "pnpm-lock.yaml": "" }, "set -e\npnpm install --frozen-lockfile", "pnpm test"],
    ["yarn berry", { "package.json": "{}", "yarn.lock": "", ".yarnrc.yml": "" }, "set -e\nyarn install --immutable", null],
    ["npm", { "package.json": '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}', "package-lock.json": "{}" }, "set -e\nnpm ci", null],
    ["packageManager field", { "package.json": '{"packageManager":"pnpm@10.0.0"}' }, "set -e\npnpm install", null],
    ["python requirements", { "requirements.txt": "pytest\n" }, "set -e\npython3 -m venv .venv && .venv/bin/pip install -r requirements.txt", ".venv/bin/python -m pytest"],
    ["uv", { "pyproject.toml": "[tool.pytest]\npytest", "uv.lock": "" }, "set -e\nuv sync --frozen", "uv run pytest"],
    ["go and rust", { "go.mod": "module x", "Cargo.toml": "[package]", "Cargo.lock": "" }, "set -e\ngo mod download\ncargo fetch --locked", "go test ./... && cargo test"],
    ["swift", { "Package.swift": "// swift" }, "set -e\nswift package resolve", "swift test"],
    ["bundler with rspec", { Gemfile: "source 'x'", "spec/a_spec.rb": "" }, "set -e\nbundle install", "bundle exec rspec"],
    ["nothing", { "README.md": "hello" }, "", null],
  ];
  for (const [label, files, script, testCommand] of cases) {
    const root = await tempDir(t, "inspect");
    await writeFiles(root, files);
    const detections = await inspectProjectForSetup(root);
    assert.equal(setupScriptFor(detections), script, label);
    assert.equal(testCommandFor(detections), testCommand, label);
    if (script) assert.ok(detections.every((detection) => detection.evidence.length > 0), `${label}: every proposal names the files it came from`);
  }
});

test("proposing reads only: nothing is written, and an existing setup script or invalid file proposes nothing", async (t) => {
  const root = await npmRepository(t);
  const { operations } = setupService(t);
  const before = await git(root, "status", "--porcelain");
  const proposal = await operations.proposeSetup({ workspacePath: root });
  assert.deepEqual([proposal.gitRepository, proposal.hasEnvironmentFile, proposal.hasSetupScript], [true, false, false]);
  assert.equal(proposal.script, "set -e\nnpm ci");
  assert.equal(proposal.testCommand, "npm test");
  assert.deepEqual(proposal.detections[0]!.evidence, ["package.json", "package-lock.json", "package.json scripts.test"]);
  assert.equal(await git(root, "status", "--porcelain"), before, "no file was created");
  assert.deepEqual((await readdir(root)).includes(".orvlet"), false);

  await writeFiles(root, { ".orvlet/environment.toml": 'version = 1\n[setup]\nscript = "make"\n' });
  const has = await operations.proposeSetup({ workspacePath: root });
  assert.deepEqual([has.hasSetupScript, has.script], [true, ""]);
  await writeFiles(root, { ".orvlet/environment.toml": "version = 9" });
  assert.match((await operations.proposeSetup({ workspacePath: root })).notes.join(" "), /invalid/u);
  await assert.rejects(operations.proposeSetup({ workspacePath: root, workspaceIdentity: "remote:host/repo" }), /local projects only/u);
});

test("the check runs the proposed commands in a fresh worktree, removes it, and leaves the project untouched", async (t) => {
  const root = await npmRepository(t);
  const { operations, parent } = setupService(t);
  const proposal = await operations.proposeSetup({ workspacePath: root });
  const statusBefore = await git(root, "status", "--porcelain");
  const worktreesBefore = await git(root, "worktree", "list");
  const started = await operations.startSetupVerification({ workspacePath: root, script: proposal.script, testCommand: proposal.testCommand });
  assert.equal(started.status, "running");
  assert.deepEqual(started.steps.map((step) => step.name), ["Install", "Test"]);
  const done = await finished(() => operations.getSetupVerification({ verificationId: started.verificationId }));
  assert.equal(done.status, "passed", JSON.stringify(done));
  assert.deepEqual(done.steps.map((step) => [step.name, step.status, step.exitCode]), [["Install", "succeeded", 0], ["Test", "succeeded", 0]]);
  assert.match(done.steps[1]!.outputTail, /tests ok/u, "the test ran, and the uncommitted dirty.txt was not in the fresh worktree");
  assert.equal(done.commit, await git(root, "rev-parse", "HEAD"));
  assert.equal(done.worktreeRemoved, true);
  assert.deepEqual(await readdir(parent).catch(() => []), [], "the fresh worktree folder is gone");
  assert.equal(await git(root, "worktree", "list"), worktreesBefore, "and Git no longer lists it");
  assert.equal(await git(root, "status", "--porcelain"), statusBefore, "the project's files are untouched");
  assert.equal((await readdir(root)).includes("node_modules"), false, "nothing was installed into the project");
  assert.equal(done.scriptSha256.length, 64);
});

test("a failing install fails the check, skips the test and removes the worktree; it cannot be saved", async (t) => {
  const root = await npmRepository(t);
  const { operations, parent } = setupService(t);
  const started = await operations.startSetupVerification({ workspacePath: root, script: "set -e\necho installing\nexit 3", testCommand: "npm test" });
  const done = await finished(() => operations.getSetupVerification({ verificationId: started.verificationId }));
  assert.equal(done.status, "failed");
  assert.deepEqual(done.steps.map((step) => [step.status, step.exitCode]), [["failed", 3], ["skipped", null]]);
  assert.match(done.steps[0]!.outputTail, /installing/u);
  assert.deepEqual(await readdir(parent).catch(() => []), []);
  await assert.rejects(operations.saveVerifiedSetup({ workspacePath: root, verificationId: started.verificationId, approved: true }), /Only a script that passed/u);
  assert.equal((await readdir(root)).includes(".orvlet"), false);
});

test("the check needs a trusted folder, a Git repository and a script that is not empty or oversized", async (t) => {
  const root = await npmRepository(t);
  await assert.rejects(setupService(t, { trusted: false }).operations.startSetupVerification({ workspacePath: root, script: "true" }), /Trust this folder/u);
  const plain = await tempDir(t, "plain");
  await writeFiles(plain, { "package.json": "{}" });
  const { operations } = setupService(t);
  const started = await operations.startSetupVerification({ workspacePath: plain, script: "true" });
  const done = await finished(() => operations.getSetupVerification({ verificationId: started.verificationId }));
  assert.equal(done.status, "failed");
  assert.match(done.error ?? "", /not a Git repository/u);
  await assert.rejects(operations.startSetupVerification({ workspacePath: root, script: "  " }), /is required/u);
  await assert.rejects(operations.startSetupVerification({ workspacePath: root, script: "x".repeat(9000) }), /too long/u);
  assert.equal(await operations.getSetupVerification({ verificationId: "nope" }), null);
});

test("saving needs the user's approval of a verified script, writes a valid file and does not enable it", async (t) => {
  const root = await npmRepository(t);
  const { operations } = setupService(t);
  const started = await operations.startSetupVerification({ workspacePath: root, script: "set -e\nnpm ci", testCommand: "npm test" });
  const done = await finished(() => operations.getSetupVerification({ verificationId: started.verificationId }));
  assert.equal(done.status, "passed");
  const save = (approved: boolean) => operations.saveVerifiedSetup({ workspacePath: root, verificationId: started.verificationId, approved });
  await assert.rejects(save(false), /needs the user's approval/u);
  await assert.rejects(operations.saveVerifiedSetup({ workspacePath: root, verificationId: started.verificationId, approved: "yes" as unknown as boolean }), /needs the user's approval/u);
  await assert.rejects(operations.saveVerifiedSetup({ workspacePath: root, verificationId: "unknown", approved: true }), /no longer available/u);
  await assert.rejects(readFile(join(root, ".orvlet", "environment.toml")), "nothing is written without approval");

  const saved = await save(true);
  assert.equal(saved.addedTestAction, true);
  const content = await readFile(join(root, ".orvlet", "environment.toml"), "utf8");
  const parsed = parseEnvironmentFile(content);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.equal(parsed.ok && parsed.definition.setup?.script.trim(), "set -e\nnpm ci");
  assert.deepEqual(parsed.ok && parsed.definition.actions.map((action) => [action.id, action.command]), [["test", "npm test"]]);
  await assert.rejects(save(true), /already saved/u);

  // The environment service sees a valid file that is not enabled: the user still reviews and enables it.
  const service = createEnvironmentService({ records: createMemoryProjectEnvironmentRecordStore(), folderTrust: { isAutomationAllowed: async () => true } });
  t.after(() => service.disposeAllAndWait());
  const state = await service.getProjectEnvironment({ workspacePath: root });
  assert.equal(state.file.status, "ok");
  assert.equal(state.trust, "untrusted");
  const wired = withEnvironmentSetupOperations(service, { folderTrust: { isAutomationAllowed: async () => true } });
  assert.equal(typeof wired.proposeSetup, "function", "the operations join the environment service channel");
  assert.equal((await wired.proposeSetup({ workspacePath: root })).hasSetupScript, true);
});

test("an existing environment file keeps its content; a file changed after the check, or a script already present, is refused", async (t) => {
  const root = await npmRepository(t);
  const existing = 'version = 1\nname = "Demo"\n\n[[actions]]\nname = "Test"\ncommand = "make test"\nicon = "test"\n';
  await writeFiles(root, { ".orvlet/environment.toml": existing });
  const { operations } = setupService(t);
  const first = await operations.startSetupVerification({ workspacePath: root, script: "set -e\nnpm ci", testCommand: "npm test" });
  assert.equal((await finished(() => operations.getSetupVerification({ verificationId: first.verificationId }))).status, "passed");
  await writeFile(join(root, ".orvlet", "environment.toml"), `${existing}# edited after the check\n`);
  await assert.rejects(operations.saveVerifiedSetup({ workspacePath: root, verificationId: first.verificationId, approved: true }), /changed since the check/u);

  const second = await operations.startSetupVerification({ workspacePath: root, script: "set -e\nnpm ci", testCommand: "npm test" });
  assert.equal((await finished(() => operations.getSetupVerification({ verificationId: second.verificationId }))).status, "passed");
  const saved = await operations.saveVerifiedSetup({ workspacePath: root, verificationId: second.verificationId, approved: true });
  assert.equal(saved.addedTestAction, false, "an existing Test action is left alone");
  const content = await readFile(join(root, ".orvlet", "environment.toml"), "utf8");
  assert.ok(content.startsWith(`${existing}# edited after the check\n`), "the existing text is kept");
  const parsed = parseEnvironmentFile(content);
  assert.ok(parsed.ok);
  assert.equal(parsed.ok && parsed.definition.setup?.script.trim(), "set -e\nnpm ci");
  assert.deepEqual(parsed.ok && parsed.definition.actions.map((action) => action.command), ["make test"]);
  await assert.rejects(operations.startSetupVerification({ workspacePath: root, script: "true" }), /already has a setup script/u);
});

test("the saved text is TOML that round trips scripts with quotes and backslashes", () => {
  const script = 'set -e\necho "a \\ b" && printf \'%s\' "$HOME"';
  const content = environmentFileWithSetup(null, script, 'npm test -- --grep "x y"', true);
  const parsed = parseEnvironmentFile(content);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.equal(parsed.ok && parsed.definition.setup?.script.trim(), script);
  assert.equal(parsed.ok && parsed.definition.actions[0]!.command, 'npm test -- --grep "x y"');
  assert.throws(() => environmentFileWithSetup(null, "echo '''", null, false), /cannot be saved safely/u);
});
