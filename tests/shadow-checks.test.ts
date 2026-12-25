// Shadow checks (specs/workspace-tasks.md, "Shadow checks") with a real git repository, real
// `git worktree` and real `make` checks: uncommitted and untracked changes are checked in a hidden
// worktree, the workspace is never touched, the worktree is removed, background runs follow
// changes, and cancel ends the checks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workspaceTasksSnapshotSchema, type DebugWorkspace, type WorkspaceTasksSnapshot } from "../packages/shared/src/debug-workbench.js";
import { createWorkspaceTaskService } from "../packages/services/src/debug-workbench/tasks/workspaceTaskService.js";
import { describeSkipped } from "../packages/services/src/debug-workbench/tasks/shadowWorktree.js";
import { workbenchEnvironment } from "../packages/services/src/debug-workbench/workbenchPolicy.js";

const TRUSTED = { isFolderTrusted: async () => true, environment: async () => workbenchEnvironment(process.env, undefined) };
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", HOME: tmpdir() };

const MAKEFILE = [
  "check:",
  "\t@echo checking",
  "\t@grep -qx ok status.txt",
  "\t@touch artifact.out",
  "extra:",
  "\t@test -f new-file.txt",
  "slow:",
  "\t@echo $$$$ > slow.pid",
  "\t@sleep 30",
  "",
].join("\n");

async function repository() {
  const root = await mkdtemp(join(tmpdir(), "orvlet-shadow-ws-"));
  const data = await mkdtemp(join(tmpdir(), "orvlet-shadow-data-"));
  await writeFile(join(root, "Makefile"), MAKEFILE);
  await writeFile(join(root, "status.txt"), "ok\n");
  await writeFile(join(root, ".gitignore"), "*.out\nslow.pid\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=T", ...args], { cwd: root, env: GIT_ENV, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "init");
  return { root, data, git, cleanup: async () => Promise.all([rm(root, { recursive: true, force: true }), rm(data, { recursive: true, force: true })]) };
}

async function until(read: () => Promise<WorkspaceTasksSnapshot>, check: (value: WorkspaceTasksSnapshot) => boolean, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = workspaceTasksSnapshotSchema.parse(await read());
    if (check(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(value.shadow).slice(0, 1500)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const finished = (value: WorkspaceTasksSnapshot) => Boolean(value.shadow.run && !["preparing", "running"].includes(value.shadow.run.state));

test("uncommitted and untracked changes are checked in a hidden worktree that is removed afterwards", { timeout: 90_000 }, async () => {
  const { root, data, git, cleanup } = await repository();
  const service = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED, env: GIT_ENV });
  const workspace: DebugWorkspace = { workspacePath: root };
  try {
    await service.discover({ workspace });
    await assert.rejects(service.runShadowCheck({ workspace }), /Choose the checks/u);
    await service.setShadowChecks({ workspace, checks: ["make:check", "make:extra"], auto: false });

    // Committed state passes `check`; `extra` needs an untracked file.
    await writeFile(join(root, "new-file.txt"), "untracked\n");
    let { runId } = await service.runShadowCheck({ workspace });
    let snapshot = await until(() => service.getState({ workspace }), (value) => value.shadow.run?.id === runId && finished(value));
    assert.equal(snapshot.shadow.run?.state, "passed", JSON.stringify(snapshot.shadow.run));
    assert.equal(snapshot.shadow.run?.changedFiles, 1, "the untracked file was copied");
    assert.match(snapshot.shadow.run!.checks[0]!.output, /checking/u);
    assert.equal(existsSync(join(root, "artifact.out")), false, "the check's output stayed in the shadow worktree");

    // An uncommitted edit that breaks the check fails in the shadow worktree; the workspace keeps it.
    await writeFile(join(root, "status.txt"), "broken\n");
    ({ runId } = await service.runShadowCheck({ workspace }));
    snapshot = await until(() => service.getState({ workspace }), (value) => value.shadow.run?.id === runId && finished(value));
    assert.equal(snapshot.shadow.run?.state, "failed");
    assert.deepEqual(snapshot.shadow.run?.checks.map((check) => check.state), ["failed", "passed"]);
    assert.match(snapshot.shadow.run?.message ?? "", /1 of 2 checks failed: make check/u);

    const worktrees = execFileSync("git", ["worktree", "list"], { cwd: root, env: GIT_ENV }).toString().trim().split("\n");
    assert.equal(worktrees.length, 1, `only the main worktree remains: ${worktrees.join(" | ")}`);
    const shadowFolders = existsSync(join(data, "shadow")) ? await readdir(join(data, "shadow"), { recursive: true }) : [];
    assert.deepEqual(shadowFolders.filter((entry) => String(entry).split("/").length > 1), [], "the shadow worktree folder is gone");
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: root, env: GIT_ENV }).toString().includes("status.txt"), true, "the user's change is untouched");
    void git;
  } finally {
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("with Check after changes on, an edit starts a background run; cancel ends a running check", { timeout: 90_000 }, async () => {
  const { root, data, cleanup } = await repository();
  const service = createWorkspaceTaskService({
    dataRoot: () => data,
    ...TRUSTED,
    env: GIT_ENV,
    shadowDebounceMs: 300,
    logger: { info: () => undefined, warn: (message, details) => console.error("WARN", message, details) },
  });
  const untrusted = createWorkspaceTaskService({ dataRoot: () => data, environment: TRUSTED.environment, isFolderTrusted: async () => false, env: GIT_ENV });
  const workspace: DebugWorkspace = { workspacePath: root };
  try {
    await untrusted.discover({ workspace });
    await assert.rejects(untrusted.setShadowChecks({ workspace, checks: ["make:check"], auto: true }), /Trust this folder/u);
    await service.discover({ workspace });
    await service.setShadowChecks({ workspace, checks: ["make:check"], auto: true });
    // macOS FSEvents drops changes made in the first moments of a new recursive watch stream; the
    // edit comes after the stream is live, as a user's edit would.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await writeFile(join(root, "status.txt"), "ok\n");
    let snapshot = await until(() => service.getState({ workspace }), (value) => value.shadow.run?.trigger === "changes" && finished(value));
    assert.equal(snapshot.shadow.run?.state, "passed");

    await service.setShadowChecks({ workspace, checks: ["make:slow"], auto: false });
    const { runId } = await service.runShadowCheck({ workspace });
    await until(() => service.getState({ workspace }), (value) => value.shadow.run?.checks[0]?.state === "running");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await service.cancelShadowCheck({ workspace, runId });
    snapshot = await until(() => service.getState({ workspace }), finished);
    assert.equal(snapshot.shadow.run?.state, "cancelled");
    assert.equal(execFileSync("git", ["worktree", "list"], { cwd: root, env: GIT_ENV }).toString().trim().split("\n").length, 1);
  } finally {
    await service.disposeAllAndWait();
    await untrusted.disposeAllAndWait();
    await cleanup();
  }
});

const runUntilDone = async (service: ReturnType<typeof createWorkspaceTaskService>, workspace: DebugWorkspace) => {
  const { runId } = await service.runShadowCheck({ workspace });
  return until(() => service.getState({ workspace }), (value) => value.shadow.run?.id === runId && finished(value));
};

test("user and repository git settings cannot empty the patch; hooks never run; leftovers of a check end", { timeout: 90_000 }, async () => {
  const { root, data, git, cleanup } = await repository();
  const sentinels = await mkdtemp(join(tmpdir(), "orvlet-shadow-sent-"));
  // A user global config and a repository config that would change or empty `git diff`.
  const external = join(sentinels, "extdiff.sh");
  await writeFile(external, `#!/bin/sh\necho ran >> ${join(sentinels, "extdiff.txt")}\n`);
  await chmod(external, 0o755);
  const globalConfig = join(sentinels, "gitconfig");
  await writeFile(globalConfig, `[diff]\n\texternal = ${external}\n\tnoprefix = true\n\trelative = true\n[color]\n\tui = always\n`);
  git("config", "diff.external", external);
  await writeFile(join(root, "Makefile"), `${MAKEFILE}bg:\n\t@(sleep 120 & echo $$! > ${join(sentinels, "bg.pid")})\n`);
  git("add", ".");
  git("commit", "-qm", "bg target");
  // Hooks installed after the test's own commits: only Orvlet's git commands could run them now.
  for (const hook of ["post-checkout", "pre-applypatch", "post-applypatch", "reference-transaction"]) {
    await writeFile(join(root, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> ${join(sentinels, "hooks.txt")}\n`);
    await chmod(join(root, ".git", "hooks", hook), 0o755);
  }
  const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, HOME: sentinels };
  // The Host environment (and so the git commands of the shadow copy) carries this user configuration.
  const service = createWorkspaceTaskService({
    dataRoot: () => data,
    ...TRUSTED,
    env,
    environment: async () => workbenchEnvironment(env, undefined),
    restoreWatchers: false,
  });
  const workspace: DebugWorkspace = { workspacePath: root };
  try {
    await service.discover({ workspace });
    await service.setShadowChecks({ workspace, checks: ["make:check", "make:bg"], auto: false });
    await writeFile(join(root, "status.txt"), "broken\n");
    const snapshot = await runUntilDone(service, workspace);
    assert.equal(snapshot.shadow.run?.state, "failed", JSON.stringify(snapshot.shadow.run));
    assert.equal(snapshot.shadow.run?.checks[0]?.state, "failed", "the uncommitted breaking change reached the shadow copy");
    assert.equal(existsSync(join(sentinels, "extdiff.txt")), false, "no external diff program ran");
    assert.equal(existsSync(join(sentinels, "hooks.txt")), false, "no repository hook ran");
    const bgPid = Number(readFileSync(join(sentinels, "bg.pid"), "utf8"));
    let alive = true;
    try {
      process.kill(bgPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "a background process left by a check is ended");
  } finally {
    await service.disposeAllAndWait();
    await rm(sentinels, { recursive: true, force: true });
    await cleanup();
  }
});

test("a workspace in a monorepo subfolder runs checks in that subfolder with its untracked files", { timeout: 90_000 }, async () => {
  const { root, data, git, cleanup } = await repository();
  const app = join(root, "packages", "app");
  await mkdir(app, { recursive: true });
  await writeFile(join(app, "Makefile"), "check:\n\t@pwd\n\t@test -f local-note.txt\n\t@grep -qx ok ../../status.txt\n");
  await writeFile(join(root, "other.txt"), "root\n");
  git("add", ".");
  git("commit", "-qm", "monorepo");
  const service = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED, env: GIT_ENV, restoreWatchers: false });
  const workspace: DebugWorkspace = { workspacePath: app };
  try {
    await service.discover({ workspace });
    await service.setShadowChecks({ workspace, checks: ["make:check"], auto: false });
    await writeFile(join(app, "local-note.txt"), "untracked in the package\n");
    let snapshot = await runUntilDone(service, workspace);
    assert.equal(snapshot.shadow.run?.state, "passed", JSON.stringify(snapshot.shadow.run));
    assert.match(snapshot.shadow.run!.checks[0]!.output, /\/packages\/app\n/u, "the check ran in the package folder");
    // An uncommitted change at the repository root reaches the check too.
    await writeFile(join(root, "status.txt"), "bad\n");
    snapshot = await runUntilDone(service, workspace);
    assert.equal(snapshot.shadow.run?.state, "failed");
  } finally {
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("Check after changes is resumed when the Host starts again", { timeout: 90_000 }, async () => {
  const { root, data, cleanup } = await repository();
  const workspace: DebugWorkspace = { workspacePath: root };
  const first = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED, env: GIT_ENV, shadowDebounceMs: 300 });
  await first.discover({ workspace });
  await first.setShadowChecks({ workspace, checks: ["make:check"], auto: true });
  await first.disposeAllAndWait();
  const second = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED, env: GIT_ENV, shadowDebounceMs: 300 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await writeFile(join(root, "status.txt"), "ok\n");
    const snapshot = await until(() => second.getState({ workspace }), (value) => value.shadow.run?.trigger === "changes" && finished(value));
    assert.equal(snapshot.shadow.run?.state, "passed");
  } finally {
    await second.disposeAllAndWait();
    await cleanup();
  }
});

test("the user's global excludes file keeps ignored files out; secret files and links are never copied, and the result says so", { timeout: 90_000 }, async () => {
  const { root, data, cleanup } = await repository();
  const home = await mkdtemp(join(tmpdir(), "orvlet-shadow-home-"));
  const ignore = join(home, "global-ignore");
  await writeFile(ignore, "dist/\nlocal.cfg\n");
  const globalConfig = join(home, ".gitconfig");
  await writeFile(globalConfig, `[core]\n\texcludesFile = ${ignore}\n`);
  await writeFile(
    join(root, "Makefile"),
    `${MAKEFILE}copied:\n\t@test -f new.js\n\t@! test -e dist/big.js\n\t@! test -e local.cfg\n\t@! test -e .env\n\t@! test -e link.js\n\t@echo copied-ok\n`,
  );
  execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=T", "commit", "-qam", "copied target"], { cwd: root, env: GIT_ENV });
  await mkdir(join(root, "dist"));
  await writeFile(join(root, "dist", "big.js"), "globally ignored build output\n");
  await writeFile(join(root, "local.cfg"), "globally ignored\n");
  await writeFile(join(root, ".env"), "API_TOKEN=do-not-copy\n");
  await writeFile(join(root, "new.js"), "export const added = true;\n");
  await symlink(join(root, "new.js"), join(root, "link.js"));
  // The user's real global configuration comes from this scratch HOME (not nulled out).
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: globalConfig, XDG_CONFIG_HOME: join(home, ".config") };
  // The Host environment (and so the git commands of the shadow copy) carries this user configuration.
  const service = createWorkspaceTaskService({
    dataRoot: () => data,
    ...TRUSTED,
    env,
    environment: async () => workbenchEnvironment(env, undefined),
    restoreWatchers: false,
  });
  const workspace: DebugWorkspace = { workspacePath: root };
  try {
    await service.discover({ workspace });
    await service.setShadowChecks({ workspace, checks: ["make:copied"], auto: false });
    const snapshot = await runUntilDone(service, workspace);
    assert.equal(snapshot.shadow.run?.state, "passed", JSON.stringify(snapshot.shadow.run));
    assert.match(snapshot.shadow.run!.checks[0]!.output, /copied-ok/u);
    assert.equal(
      snapshot.shadow.run?.notCopied,
      "Not copied into the shadow copy: 1 file that may contain secrets, 1 symbolic link.",
    );
  } finally {
    await service.disposeAllAndWait();
    await rm(home, { recursive: true, force: true });
    await cleanup();
  }
});

test("untracked files past the copy limit are reported, not dropped silently", () => {
  assert.equal(
    describeSkipped({ secret: 0, links: 0, special: 0, overLimit: 3 }),
    "Not copied into the shadow copy: 3 files over the 500-file / 20 MiB limit.",
  );
  assert.equal(describeSkipped({ secret: 0, links: 0, special: 0, overLimit: 0 }), undefined);
});

// Spec: specs/workspace-tasks.md, "Startup ordering". Real owner/config/watch/check route.
test("saved watcher startup admission settles before setter acknowledgement and the first edit starts a real check", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await repository();
  const workspace: DebugWorkspace = { workspacePath: root };
  const first = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED, env: GIT_ENV, restoreWatchers: false });
  await first.discover({ workspace });
  await first.setShadowChecks({ workspace, checks: ["make:check"], auto: true });
  await first.disposeAllAndWait();
  let resume!: () => void;
  let entered!: () => void;
  const startupEntered = new Promise<void>((resolve) => { entered = resolve; });
  const startupReleased = new Promise<void>((resolve) => { resume = resolve; });
  let acquisitions = 0;
  const second = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED, env: GIT_ENV, shadowDebounceMs: 50,
    parkingAdmission: { async acquireUse() { if (++acquisitions === 1) { entered(); await startupReleased; } return { release() {} }; } },
  });
  try {
    await startupEntered;
    let acknowledged = false;
    const changed = second.setShadowChecks({ workspace, checks: ["make:check"], auto: true }).then(() => { acknowledged = true; });
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    assert.equal(acknowledged, false, "The public setter cannot acknowledge replacement before its startup owner settles.");
    resume(); await changed;
    await writeFile(join(root, "status.txt"), "ok\n");
    const snapshot = await until(() => second.getState({ workspace }), (value) => value.shadow.run?.trigger === "changes" && finished(value));
    assert.equal(snapshot.shadow.run?.state, "passed");
  } finally { resume(); await second.disposeAllAndWait(); await cleanup(); }
});
