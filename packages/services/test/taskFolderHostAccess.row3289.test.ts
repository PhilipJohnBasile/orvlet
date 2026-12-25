// Run with: pnpm exec tsx --test packages/services/test/taskFolderHostAccess.row3289.test.ts
// Row 3289: the Host access behind the Git pane's Task folders section, on real temporary repositories
// (specs/multi-folder-projects.md, "Desktop wiring").
import assert from "node:assert/strict";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createTaskFolderStore } from "../src/workspace/taskFolderStore.js";
import { createTaskFolderHostAccess } from "../src/workspace/taskFolderHostAccess.js";

const gitProvider = createGitCommandProvider();

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await gitProvider.run({ cwd, args, trust: "internal-write" });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

async function initRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "row3289@example.test"]);
  await git(dir, ["config", "user.name", "Row 3289"]);
  await writeFile(join(dir, "README.md"), "# repo\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "Initial commit"]);
  return realpath(dir);
}

const exists = (path: string) => access(path).then(() => true, () => false);

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-task-folder-host-")));
  const work = join(root, "work");
  const project = join(work, "project");
  await mkdir(project, { recursive: true });
  const app = await initRepo(join(project, "app"));
  const lib = await initRepo(join(project, "libs", "lib"));
  const nested = await initRepo(join(project, "nested", "inner", "lib2"));
  const tooDeep = await initRepo(join(project, "deep", "a", "b", "too-deep"));
  const vendor = await initRepo(join(project, "vendor", "excluded"));
  const sibling = await initRepo(join(work, "shared-sibling"));
  await git(app, ["worktree", "add", "-b", "linked", join(project, "linked-wt")]);
  await mkdir(join(work, "plain-folder"), { recursive: true });
  await writeFile(join(project, "multi.code-workspace"), `{
    // JSONC with comments and a trailing comma
    "folders": [
      { "path": "../shared-sibling" },
      { "path": "../missing-folder" },
      { "path": "../plain-folder" },
    ],
  }`);
  const store = createTaskFolderStore({ filePath: join(root, "store", "task-folders.json") });
  const access = createTaskFolderHostAccess({ store, gitCommandProvider: gitProvider, worktreesRootDir: join(root, "worktrees") });
  const projectReal = await realpath(project);
  return { root, project: projectReal, app, lib, nested, tooDeep, vendor, sibling, store, host: access };
}

test("view: bounded discovery, linked worktree and exclusions, .code-workspace suggestions, nothing saved", async () => {
  const f = await fixture();
  try {
    const target = { workspacePath: f.project };
    const view = await f.host.getTaskFolders(target);
    const found = new Set(view.discovered.map((repo) => repo.realPath));
    for (const repo of [f.app, f.lib, f.nested, f.vendor, f.sibling]) assert.ok(found.has(repo), `discovered ${repo}`);
    assert.ok(!found.has(f.tooDeep), "a repository four levels down is beyond the default depth");
    assert.ok(![...found].some((path) => path.endsWith("linked-wt")), "a linked worktree is never discovered");
    assert.equal(view.discovered.find((repo) => repo.realPath === f.sibling)?.relation, "sibling");
    assert.equal(view.choices.length, 0, "a plain wrapper folder has no launch choices until one is added");
    const byPath = new Map(view.suggestions.map((item) => [item.rawPath, item]));
    assert.equal(byPath.get("../shared-sibling")?.isGitRepository, true);
    assert.equal(byPath.get("../missing-folder")?.exists, false);
    assert.equal(byPath.get("../plain-folder")?.isGitRepository, false);
    assert.deepEqual(await f.store.getTrackedRepositories(target), [], "reading the view tracks nothing");

    const excluded = await f.host.updateTaskFolderProject({ ...target, action: "exclude", path: f.vendor });
    assert.ok(!excluded.discovered.some((repo) => repo.realPath === f.vendor), "an excluded repository is no longer discovered");
    const included = await f.host.updateTaskFolderProject({ ...target, action: "include", path: f.vendor });
    assert.ok(included.discovered.some((repo) => repo.realPath === f.vendor));
    await assert.rejects(() => f.host.updateTaskFolderProject({ ...target, action: "track", path: join(f.project, "linked-wt") }), /linked worktree/u);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("launch a subset, attach, changes per member, restore, confirmed removal keeps dirty member and branches", async () => {
  const f = await fixture();
  try {
    const target = { workspacePath: f.project };
    for (const path of [f.app, f.lib, f.sibling]) await f.host.updateTaskFolderProject({ ...target, action: "track", path });
    const view = await f.host.getTaskFolders(target);
    assert.deepEqual(view.choices.map((choice) => choice.path).sort(), [f.app, f.lib, f.sibling].sort());

    await assert.rejects(
      () => f.host.createTaskFolder({ ...target, taskId: "tf-1", branch: "task-folder/1", repositories: [f.nested] }),
      /not a launch choice/u,
    );
    const manifest = await f.host.createTaskFolder({ ...target, taskId: "tf-1", branch: "task-folder/1", repositories: [f.app, f.lib] });
    assert.deepEqual(manifest.repositories.map((member) => member.repositoryPath).sort(), [f.app, f.lib].sort());

    const attached = await f.host.attachTaskFolderRepository({ ...target, taskId: "tf-1", repositoryPath: f.sibling });
    assert.equal(attached.repositories.length, 3);
    const appMember = attached.repositories.find((member) => member.repositoryPath === f.app)!;
    const libMember = attached.repositories.find((member) => member.repositoryPath === f.lib)!;
    const siblingMember = attached.repositories.find((member) => member.repositoryPath === f.sibling)!;

    await writeFile(join(appMember.worktreePath, "README.md"), "# repo\nchanged\n");
    await writeFile(join(appMember.worktreePath, "new.txt"), "one\ntwo\n");
    const withChanges = await f.host.getTaskFolders(target);
    const entry = withChanges.taskFolders.find((item) => item.manifest.taskId === "tf-1")!;
    const appStatus = entry.members.find((member) => member.repositoryIdentity === appMember.repositoryIdentity)!;
    const readme = appStatus.changes?.find((change) => change.repoRelativePath === "README.md");
    const added = appStatus.changes?.find((change) => change.repoRelativePath === "new.txt");
    assert.deepEqual([readme?.added, readme?.removed, readme?.section], [1, 0, "unstaged"]);
    assert.deepEqual([added?.added, added?.section], [2, "untracked"]);
    assert.deepEqual(entry.members.find((member) => member.repositoryIdentity === libMember.repositoryIdentity)?.changes, []);

    await git(f.lib, ["worktree", "remove", libMember.worktreePath]);
    const missing = await f.host.getTaskFolders(target);
    assert.equal(missing.taskFolders[0]!.members.find((member) => member.repositoryIdentity === libMember.repositoryIdentity)?.checkout, "missing");
    const restored = await f.host.restoreTaskFolder({ ...target, taskId: "tf-1" });
    assert.deepEqual(restored.restored, [libMember.worktreePath]);

    await assert.rejects(() => f.host.removeTaskFolder({ ...target, taskId: "tf-1" }), /confirmation/u);
    assert.ok(await exists(appMember.worktreePath), "nothing removed without confirm");

    await assert.rejects(f.host.removeTaskFolder({ ...target, taskId: "tf-1", confirm: true, expectedRevision: manifest.updatedAt }), /changed/u);
    const removal = await f.host.removeTaskFolder({ ...target, taskId: "tf-1", confirm: true, expectedRevision: attached.updatedAt });
    assert.deepEqual(removal.removed.sort(), [libMember.worktreePath, siblingMember.worktreePath].sort());
    assert.equal(removal.kept.length, 1);
    assert.equal(removal.kept[0]!.worktreePath, appMember.worktreePath);
    assert.match(removal.kept[0]!.reason, /local entr/u);
    assert.equal(removal.manifestRemoved, false);
    assert.ok(await exists(join(appMember.worktreePath, "new.txt")), "the dirty member keeps its files");
    for (const repo of [f.app, f.lib, f.sibling]) {
      assert.match(await git(repo, ["rev-parse", "--verify", "refs/heads/task-folder/1"]), /^[0-9a-f]{40}$/u, `branch kept in ${repo}`);
    }
    const after = await f.host.getTaskFolders(target);
    assert.deepEqual(after.taskFolders[0]!.manifest.repositories.map((member) => member.repositoryPath), [f.app]);

    await rm(join(appMember.worktreePath, "new.txt"));
    await git(appMember.worktreePath, ["checkout", "--", "README.md"]);
    const finalRemoval = await f.host.removeTaskFolder({ ...target, taskId: "tf-1", confirm: true, expectedRevision: after.taskFolders[0]!.manifest.updatedAt });
    assert.equal(finalRemoval.manifestRemoved, true);
    assert.equal((await f.host.getTaskFolders(target)).taskFolders.length, 0);
    assert.equal(await exists(manifest.realRootPath), false, "the emptied task folder directory is removed");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("redirected checkouts, switched branches and unexpected links are kept", async () => {
  const f = await fixture();
  try {
    const target = { workspacePath: f.project };
    await f.host.updateTaskFolderProject({ ...target, action: "track", path: f.app });
    const task = { ...target, taskId: "guard" };
    const launch = { ...task, branch: "task-folder/guard" };
    const manifest = await f.host.createTaskFolder(launch);
    await assert.rejects(f.host.createTaskFolder(launch), /already exists/u);
    const member = manifest.repositories[0]!;
    const keep = join(f.root, "keep");
    const otherLink = join(manifest.realRootPath, "unexpected-link");
    await writeFile(keep, "one\ntwo\n");
    await symlink(keep, otherLink);
    const linkedFile = join(member.worktreePath, "untracked-link");
    await symlink(keep, linkedFile);
    const view = await f.host.getTaskFolders(target);
    const changes = view.taskFolders[0]!.members[0]!.changes;
    assert.equal(changes?.find((change) => change.path === linkedFile)?.added, 0, "do not read through links");
    await rm(linkedFile);
    const saved = join(f.root, "saved");
    await rename(member.worktreePath, saved);
    await symlink(f.sibling, member.worktreePath);
    const request = { ...task, expectedRevision: manifest.updatedAt, confirm: true };
    const refused = await f.host.removeTaskFolder(request);
    assert.equal(refused.kept.length, 1);
    await assert.rejects(f.host.restoreTaskFolder(task), /redirected/u);
    assert.equal((await f.host.rewindTaskFolder(task)).skipped.length, 1);
    assert.ok(await exists(join(f.sibling, ".git")));
    await rm(member.worktreePath);
    await rename(saved, member.worktreePath);
    await git(member.worktreePath, ["switch", "-c", "manual"]);
    assert.equal((await f.host.removeTaskFolder(request)).kept.length, 1);
    assert.equal((await f.host.rewindTaskFolder(task)).skipped.length, 1);
    await git(member.worktreePath, ["switch", manifest.branch]);
    assert.equal((await f.host.removeTaskFolder(request)).manifestRemoved, true);
    assert.ok((await lstat(otherLink)).isSymbolicLink());
    assert.equal(await readFile(keep, "utf8"), "one\ntwo\n");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a failed attach restores a wrapper link and a redirected parent never receives a checkout", async () => {
  const f = await fixture();
  try {
    const target = { workspacePath: f.project };
    await f.host.updateTaskFolderProject({ ...target, action: "track", path: f.app });
    const task = { ...target, taskId: "attach" };
    const manifest = await f.host.createTaskFolder({ ...task, branch: "task-folder/attach" });
    for (const path of [f.vendor, f.lib]) await f.host.updateTaskFolderProject({ ...target, action: "track", path });
    await assert.rejects(f.host.attachTaskFolderRepository({ ...task, repositoryPath: f.lib }), /redirected/u);
    const extra = await initRepo(join(f.project, "extra"));
    const link = join(manifest.projectPath, "extra");
    await symlink(extra, link);
    await f.host.updateTaskFolderProject({ ...target, action: "track", path: extra });
    await writeFile(join(extra, ".git", "worktrees"), "block worktree creation");
    await assert.rejects(f.host.attachTaskFolderRepository({ ...task, repositoryPath: extra }), /Could not create worktree/u);
    assert.ok((await lstat(link)).isSymbolicLink());
    assert.equal(await realpath(link), extra);
    assert.equal(await git(extra, ["branch", "--list", manifest.branch]), "", "failed worktree did not leak a branch");
    const redirected = join(f.project, "redirected");
    await mkdir(redirected);
    await symlink(join(extra, ".git"), join(redirected, ".git"));
    await assert.rejects(f.host.updateTaskFolderProject({ ...target, action: "track", path: redirected }), /existing Git repository/u);
    assert.deepEqual((await f.store.getTaskFolder(task, task.taskId))?.repositories, manifest.repositories);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a project stored under another owner's key blocks reads and edits without rewriting the file", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-store-owner-")));
  try {
    const store = createTaskFolderStore({ filePath: join(root, "task-folders.json") });
    const other = join(root, "other");
    const entry = { workspacePath: other, projectKey: other, trackedRepositories: [], exclusions: [], taskFolders: {} };
    const wrong = JSON.stringify({ version: 1, projects: { [root]: entry } });
    await writeFile(store.filePath, wrong);
    await assert.rejects(store.getTrackedRepositories({ workspacePath: root }), /owner/u);
    await assert.rejects(store.setExclusions({ workspacePath: root }, [other]), /owner/u);
    assert.equal(await readFile(store.filePath, "utf8"), wrong);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
