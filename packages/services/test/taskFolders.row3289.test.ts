// Run with: pnpm exec tsx --test packages/services/test/taskFolders.row3289.test.ts
// Parity row #3289: Coordinated multi-repository worktree TaskFolders, child/sibling repo discovery,
// .code-workspace JSONC suggestions, strict workspaceIdentity isolation, per-repo rewind, and
// fail-closed Host approval gating on worktreeLayout. CPU-only tests over real temporary Git fixtures.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canonicalizeWorktreeLayoutConfig,
  computeWorktreeLayoutHash,
  createWorktreeLayoutApproval,
  taskFolderLaunchRequestSchema,
  taskFolderManifestSchema,
  worktreeLayoutConfigSchema,
  type TaskFoldersStoreFile,
  type TrackedRepository,
  type WorktreeLayoutConfig,
} from "@orvlet/shared/task-folders";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import {
  WorktreeLayoutApprovalError,
  attachRepositoryToTaskFolder,
  createTaskFolder,
  createTaskFolderStore,
  createTaskFoldersManager,
  discoverProjectRepositories,
  parseCodeWorkspaceSuggestions,
  restoreMissingTaskFolderWorktrees,
  rewindTaskFolder,
  runWorktreeLayout,
} from "../src/workspace/index.js";

const gitProvider = createGitCommandProvider();

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await gitProvider.run({ cwd, args, trust: "internal-write" });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function createFixtureEnv() {
  const tempRoot = await realpath(await mkdtemp(join(tmpdir(), "orvlet-task-folders-row3289-")));
  const homeDir = join(tempRoot, "home");
  const storePath = join(homeDir, ".orvlet", "v2", "task-folders.json");
  const worktreesRootDir = join(tempRoot, "managed-worktrees");
  await mkdir(homeDir, { recursive: true });

  async function initRepo(relativePath: string, initialFiles: Record<string, string> = { "README.md": `# ${relativePath}\n` }) {
    const repoDir = join(tempRoot, relativePath);
    await mkdir(repoDir, { recursive: true });
    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["config", "user.email", "row3289@example.test"]);
    await git(repoDir, ["config", "user.name", "Row 3289 Test"]);
    for (const [file, content] of Object.entries(initialFiles)) {
      const target = join(repoDir, file);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, content, "utf8");
    }
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "Initial commit"]);
    return await realpath(repoDir);
  }

  const store = createTaskFolderStore({ filePath: storePath });
  const manager = createTaskFoldersManager({
    store,
    gitCommandProvider: gitProvider,
    worktreesRootDir,
  });

  return {
    tempRoot,
    homeDir,
    storePath,
    worktreesRootDir,
    store,
    manager,
    initRepo,
    cleanup: () => rm(tempRoot, { recursive: true, force: true }),
  };
}

test("discoverProjectRepositories finds bounded-depth child & sibling repos while excluding linked worktrees, build dirs, submodules, and user exclusions", async () => {
  const env = await createFixtureEnv();
  try {
    const workspaceRoot = join(env.tempRoot, "projects", "monorepo");
    await mkdir(workspaceRoot, { recursive: true });

    const apiRepo = await env.initRepo("projects/monorepo/services/api");
    const webRepo = await env.initRepo("projects/monorepo/apps/web");
    const depth3Repo = await env.initRepo("projects/monorepo/packages/nested/leaf");
    await env.initRepo("projects/monorepo/packages/nested/too/deep");
    const siblingRepo = await env.initRepo("projects/shared-contracts");
    await env.initRepo("projects/monorepo/vendor/excluded-sdk");
    await env.initRepo("projects/monorepo/node_modules/fake-pkg");
    await env.initRepo("projects/monorepo/dist/built-repo");
    await env.initRepo("projects/monorepo/target/rust-out");

    // Linked worktree inside the workspace must be excluded (`.git` file pointing to `worktrees/`).
    const linkedWorktreeDir = join(workspaceRoot, "linked-api-wt");
    await git(apiRepo, ["worktree", "add", "-b", "wt-branch", linkedWorktreeDir]);

    // Submodule declared in `.gitmodules` must be excluded.
    const subRepo = await env.initRepo("projects/monorepo/submodules/vendor-sub");
    await writeFile(
      join(workspaceRoot, ".gitmodules"),
      '[submodule "vendor-sub"]\n\tpath = submodules/vendor-sub\n',
      "utf8",
    );

    // Symlink alias to an already-discovered repo must normalize via realpath and not duplicate.
    await symlink(webRepo, join(workspaceRoot, "web-alias"));

    let statsObserved: { visitedDirectories: number; truncated: boolean } | undefined;
    const discovered = await discoverProjectRepositories(workspaceRoot, {
      maxDepth: 3,
      exclusions: ["vendor/excluded-sdk", "ignored-*"],
      homeDir: env.homeDir,
      onStats: (stats) => {
        statsObserved = stats;
      },
    });

    assert.ok(statsObserved && statsObserved.visitedDirectories > 0);
    assert.equal(statsObserved?.truncated, false);

    const byName = Object.fromEntries(discovered.map((entry) => [entry.name, entry]));
    assert.deepEqual(Object.keys(byName).sort(), ["api", "leaf", "shared-contracts", "web"]);
    assert.equal(byName.api?.realPath, apiRepo);
    assert.equal(byName.api?.relation, "child");
    assert.equal(byName.api?.depth, 2);
    assert.equal(byName.web?.realPath, webRepo);
    assert.equal(byName.leaf?.realPath, depth3Repo);
    assert.equal(byName.leaf?.depth, 3);
    assert.equal(byName["shared-contracts"]?.realPath, siblingRepo);
    assert.equal(byName["shared-contracts"]?.relation, "sibling");
    assert.equal(byName["shared-contracts"]?.relativePath, "../shared-contracts");
    assert.ok(!discovered.some((r) => r.realPath === subRepo));

    // Verify maxVisited cap truncates cleanly without throwing.
    let capTruncated = false;
    const capped = await discoverProjectRepositories(workspaceRoot, {
      maxDepth: 3,
      maxVisited: 2,
      homeDir: env.homeDir,
      onStats: (s) => {
        capTruncated = s.truncated;
      },
    });
    assert.equal(capTruncated, true);
    assert.ok(capped.length <= 2);
  } finally {
    await env.cleanup();
  }
});

test("parseCodeWorkspaceSuggestions parses JSONC comments & trailing commas and returns candidate suggestions without mutating store or config", async () => {
  const env = await createFixtureEnv();
  try {
    const workspaceRoot = join(env.tempRoot, "code-ws", "main-app");
    await mkdir(join(workspaceRoot, "docs"), { recursive: true });
    const apiRepo = await env.initRepo("code-ws/main-app/api");
    const externalRepo = await env.initRepo("code-ws/external-lib");
    const linkedWt = join(env.tempRoot, "code-ws", "external-wt");
    await git(externalRepo, ["worktree", "add", "-b", "ext-wt", linkedWt]);

    const codeWorkspacePath = join(workspaceRoot, "team.code-workspace");
    await writeFile(
      codeWorkspacePath,
      `{
        // Single-line JSONC comment with "quotes" and https://example.test/not-a-comment
        /* Multi-line block comment
           spanning lines */
        "folders": [
          { "path": "api", "name": "Backend API /* keep */" },
          { "path": "../external-lib", "name": "External Lib", },
          { "path": "../external-wt" },
          { "path": "docs", },
          { "path": "../missing-folder", },
        ],
        "settings": {
          "files.exclude": { "**/.git": true, },
        },
      }`,
      "utf8",
    );

    const suggestions = await parseCodeWorkspaceSuggestions(codeWorkspacePath, { workspaceRoot });
    assert.equal(suggestions.length, 5);

    const apiSug = suggestions.find((s) => s.rawPath === "api")!;
    assert.equal(apiSug.name, "Backend API /* keep */");
    assert.equal(apiSug.realPath, apiRepo);
    assert.equal(apiSug.exists, true);
    assert.equal(apiSug.isGitRepository, true);
    assert.equal(apiSug.isLinkedWorktree, false);
    assert.equal(apiSug.insideWorkspaceRoot, true);

    const extSug = suggestions.find((s) => s.rawPath === "../external-lib")!;
    assert.equal(extSug.realPath, externalRepo);
    assert.equal(extSug.exists, true);
    assert.equal(extSug.isGitRepository, true);
    assert.equal(extSug.isLinkedWorktree, false);
    assert.equal(extSug.insideWorkspaceRoot, false);

    const wtSug = suggestions.find((s) => s.rawPath === "../external-wt")!;
    assert.equal(wtSug.exists, true);
    assert.equal(wtSug.isGitRepository, true);
    assert.equal(wtSug.isLinkedWorktree, true);

    const docsSug = suggestions.find((s) => s.rawPath === "docs")!;
    assert.equal(docsSug.exists, true);
    assert.equal(docsSug.isDirectory, true);
    assert.equal(docsSug.isGitRepository, false);

    const missingSug = suggestions.find((s) => s.rawPath === "../missing-folder")!;
    assert.equal(missingSug.exists, false);
    assert.equal(missingSug.realPath, null);
    assert.equal(missingSug.isGitRepository, false);

    // Must never mutate project configuration or TaskFolderStore automatically.
    await assert.rejects(stat(env.storePath), { code: "ENOENT" });
    assert.deepEqual(await env.store.getTrackedRepositories({ workspacePath: workspaceRoot }), []);
  } finally {
    await env.cleanup();
  }
});

test("createTaskFolder supports subset selection, full tracked set, branch collision coordination, and atomic rollback on broken repo", async () => {
  const env = await createFixtureEnv();
  try {
    const projectRoot = join(env.tempRoot, "shop");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "AGENTS.md"), "Shop rules\n", "utf8");

    const apiRepo = await env.initRepo("shop/api");
    const webRepo = await env.initRepo("shop/web");
    const workerRepo = await env.initRepo("shop/worker");

    const tracked: TrackedRepository[] = [
      { path: apiRepo, name: "api" },
      { path: webRepo, name: "web" },
      { path: workerRepo, name: "worker" },
    ];
    await env.store.setTrackedRepositories({ workspacePath: projectRoot }, tracked);

    // Verify 0o600 permissions on durable store file.
    const storeInfo = await stat(env.storePath);
    assert.equal(storeInfo.mode & 0o777, 0o600);

    // 1. Subset launch: only api and web get worktrees; worker is omitted.
    const subsetReq = taskFolderLaunchRequestSchema.parse({
      taskId: "task-subset",
      workspacePath: projectRoot,
      branch: "t3/feat-checkout",
      repositories: [apiRepo, webRepo],
    });
    const subsetManifest = await env.manager.createTaskFolder(subsetReq);
    assert.equal(subsetManifest.repositories.length, 2);
    assert.equal(subsetManifest.branch, "t3/feat-checkout");
    assert.ok((await lstat(join(subsetManifest.projectPath, "AGENTS.md"))).isSymbolicLink());
    await assert.rejects(stat(join(subsetManifest.rootPath, "worker")), { code: "ENOENT" });
    for (const member of subsetManifest.repositories) {
      assert.equal(await git(member.worktreePath, ["symbolic-ref", "--short", "HEAD"]), "t3/feat-checkout");
    }

    // 2. Full set launch: omitting `repositories` checks out all 3 tracked repos, coordinating past existing branch name!
    const fullManifest = await createTaskFolder(
      {
        taskId: "task-full",
        workspacePath: projectRoot,
        branch: "t3/feat-checkout",
      },
      { store: env.store, gitCommandProvider: gitProvider, worktreesRootDir: env.worktreesRootDir },
    );
    assert.equal(fullManifest.repositories.length, 3);
    assert.equal(fullManifest.branch, "t3/feat-checkout-2");
    for (const member of fullManifest.repositories) {
      assert.equal(await git(member.worktreePath, ["symbolic-ref", "--short", "HEAD"]), "t3/feat-checkout-2");
    }

    // 3. Atomic rollback: first repo (`api`) succeeds, second repo (`broken`) fails mid-way during `git worktree add`.
    const brokenRepo = await env.initRepo("shop/broken");
    await writeFile(join(brokenRepo, ".git", "worktrees"), "blocked-file-not-dir", "utf8");

    const apiBranchesBefore = await git(apiRepo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    const apiWorktreesBefore = (await git(apiRepo, ["worktree", "list", "--porcelain"]))
      .split("\n")
      .filter((line) => line.startsWith("worktree "));

    await assert.rejects(
      env.manager.createTaskFolder({
        taskId: "task-rollback",
        workspacePath: projectRoot,
        branch: "t3/atomic-rollback-branch",
        trackedFolders: [apiRepo, brokenRepo],
        repositories: [apiRepo, brokenRepo],
      }),
      /Could not create worktree for broken/u,
    );

    const apiBranchesAfter = await git(apiRepo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    const apiWorktreesAfter = (await git(apiRepo, ["worktree", "list", "--porcelain"]))
      .split("\n")
      .filter((line) => line.startsWith("worktree "));

    assert.equal(apiBranchesAfter, apiBranchesBefore, "newly created branch in apiRepo must be rolled back");
    assert.deepEqual(apiWorktreesAfter, apiWorktreesBefore, "partial worktree in apiRepo must be rolled back");
    assert.equal(
      await env.store.getTaskFolder({ workspacePath: projectRoot }, "task-rollback"),
      null,
      "failed task folder manifest must not remain in store",
    );
  } finally {
    await env.cleanup();
  }
});

test("invalid short base names leave an earlier launch and the link for an unattached repo intact", async () => {
  const env = await createFixtureEnv();
  try {
    const workspacePath = join(env.tempRoot, "site");
    const repo = await env.initRepo("site/api");
    const extra = await env.initRepo("site/docs");
    const task = { workspacePath, taskId: "existing" };
    const launch = { ...task, branch: "work/site", repositories: [repo] };
    await env.store.setTrackedRepositories(task, [{ path: repo, name: "api" }, { path: extra, name: "docs" }]);
    const first = await env.manager.createTaskFolder({ ...launch, baseBranch: "refs/heads/main" });
    const link = join(first.projectPath, "docs");
    await symlink(extra, link);
    const before = await readFile(env.storePath, "utf8");
    const worktreesRootDir = join(env.tempRoot, "second-launch");
    const calls: string[][] = [];
    const deps = {
      store: env.store, worktreesRootDir,
      gitCommandProvider: {
        ...gitProvider,
        async run({ args }: { args: string[] }): Promise<never> {
          calls.push(args);
          throw new Error("Git unavailable");
        },
      },
    };
    for (const baseBranch of ["-draft", "origin/-draft", "refs/heads/-draft", "refs/heads/origin/-draft", "origin/@", "HEAD~1", " "]) {
      assert.equal(taskFolderLaunchRequestSchema.safeParse({ ...launch, baseBranch }).success, false);
      assert.equal(taskFolderManifestSchema.safeParse({ ...first, baseBranch }).success, false);
      await assert.rejects(createTaskFolder({ ...launch, baseBranch, startFromOrigin: true }, deps));
      await assert.rejects(
        attachRepositoryToTaskFolder({ ...task, repositoryPath: extra, baseBranch, startFromOrigin: true }, deps),
        /not a valid Git base branch name/u,
      );
    }
    assert.deepEqual(calls, []);
    await assert.rejects(lstat(worktreesRootDir), { code: "ENOENT" });
    assert.ok((await lstat(link)).isSymbolicLink());
    assert.equal(await realpath(link), extra);
    assert.equal(await readFile(env.storePath, "utf8"), before);

    // A later failure during a valid launch must not delete the first launch's manifest either.
    await assert.rejects(createTaskFolder({ ...launch, baseBranch: "main" }, deps), /Git unavailable/u);
    assert.equal(calls.length, 1);
    assert.deepEqual(await env.store.getTaskFolder(task, task.taskId), first);
  } finally {
    await env.cleanup();
  }
});

test("version 1 base labels survive reads and unrelated writes but cannot become the base for a new checkout", async () => {
  const env = await createFixtureEnv();
  try {
    const workspacePath = join(env.tempRoot, "library");
    const repo = await env.initRepo("library/api");
    const extra = await env.initRepo("library/docs");
    const task = { workspacePath, taskId: "old" };
    await env.store.setTrackedRepositories(task, [{ path: repo, name: "api" }, { path: extra, name: "docs" }]);
    const first = await env.manager.createTaskFolder({ ...task, branch: "work/old", repositories: [repo], baseBranch: "main" });
    await git(repo, ["commit", "--allow-empty", "-m", "Advance main"]);
    assert.equal(await git(repo, ["rev-parse", "HEAD~1"]), first.repositories[0]!.baseCommit);
    const saved = JSON.parse(await readFile(env.storePath, "utf8")) as TaskFoldersStoreFile;
    const legacy = saved.projects[first.projectKey]!.taskFolders[task.taskId]!;
    legacy.baseBranch = "HEAD~1";
    const bytes = JSON.stringify(saved);
    await writeFile(env.storePath, bytes);

    assert.deepEqual(await env.store.listTaskFolders(task), [legacy]);
    assert.equal(await readFile(env.storePath, "utf8"), bytes);
    const other = { workspacePath, workspaceIdentity: "remote:ssh:other" };
    await env.store.setExclusions(other, ["vendor"]);
    assert.deepEqual(await env.store.getExclusions(other), ["vendor"]);
    assert.deepEqual(await env.store.getTaskFolder(task, task.taskId), legacy);
    assert.deepEqual((await env.manager.restoreMissingTaskFolderWorktrees(task)).intact, [legacy.repositories[0]!.worktreePath]);
    await assert.rejects(env.store.putTaskFolder({ ...legacy, taskId: "new" }), /Invalid Git base branch name/u);
    await assert.rejects(env.store.putTaskFolder({ ...legacy, baseBranch: "HEAD^" }), /Invalid Git base branch name/u);
    await assert.rejects(env.manager.attachRepositoryToTaskFolder({ ...task, repositoryPath: extra }), /not a valid Git base branch name/u);
    const attached = await env.manager.attachRepositoryToTaskFolder({ ...task, repositoryPath: extra, baseBranch: "origin/main" });
    assert.equal(attached.repositories.length, 2);
    assert.deepEqual(attached.repositories[0], legacy.repositories[0]);
    assert.equal(attached.repositories[1]!.baseCommit, await git(extra, ["rev-parse", "HEAD"]));
    assert.equal((await env.store.getTaskFolder(task, task.taskId))?.baseBranch, legacy.baseBranch);
  } finally {
    await env.cleanup();
  }
});

test("attachRepositoryToTaskFolder attaches an additional tracked repo later and restoreMissingTaskFolderWorktrees recreates deleted checkouts", async () => {
  const env = await createFixtureEnv();
  try {
    const projectRoot = join(env.tempRoot, "platform", "core");
    await mkdir(projectRoot, { recursive: true });
    const serviceA = await env.initRepo("platform/core/service-a");
    const siblingB = await env.initRepo("platform/sibling-b");

    await env.store.setTrackedRepositories({ workspacePath: projectRoot }, [
      { path: serviceA, name: "service-a" },
      { path: siblingB, name: "sibling-b" },
    ]);

    // Launch with only serviceA
    const initial = await env.manager.createTaskFolder({
      taskId: "task-attach-restore",
      workspacePath: projectRoot,
      branch: "t3/attach-flow",
      repositories: [serviceA],
    });
    assert.equal(initial.repositories.length, 1);

    // Attach siblingB after launch
    const updated = await attachRepositoryToTaskFolder(
      {
        taskId: "task-attach-restore",
        workspacePath: projectRoot,
        repositoryPath: siblingB,
      },
      { store: env.store, gitCommandProvider: gitProvider, worktreesRootDir: env.worktreesRootDir },
    );
    assert.equal(updated.repositories.length, 2);
    const attachedB = updated.repositories.find((r) => r.repositoryPath === siblingB)!;
    assert.ok(attachedB);
    assert.equal(await git(attachedB.worktreePath, ["symbolic-ref", "--short", "HEAD"]), "t3/attach-flow");

    // Commit a new file on the task branch inside attachedB, and an uncommitted note inside serviceA
    await writeFile(join(attachedB.worktreePath, "feature.txt"), "committed on task branch\n", "utf8");
    await git(attachedB.worktreePath, ["add", "feature.txt"]);
    await git(attachedB.worktreePath, ["commit", "-m", "Add feature.txt"]);
    const committedSha = await git(attachedB.worktreePath, ["rev-parse", "HEAD"]);

    const serviceAMember = updated.repositories.find((r) => r.repositoryPath === serviceA)!;
    await writeFile(join(serviceAMember.worktreePath, "keep-me.txt"), "untouched sibling\n", "utf8");

    // Delete attachedB's worktree directory on disk, then restore missing checkouts
    await rm(attachedB.worktreePath, { recursive: true, force: true });
    await assert.rejects(stat(attachedB.worktreePath), { code: "ENOENT" });

    const restoreOutcome = await restoreMissingTaskFolderWorktrees(
      {
        taskId: "task-attach-restore",
        workspacePath: projectRoot,
      },
      { store: env.store, gitCommandProvider: gitProvider, worktreesRootDir: env.worktreesRootDir },
    );

    assert.deepEqual(restoreOutcome.restored, [attachedB.worktreePath]);
    assert.deepEqual(restoreOutcome.intact, [serviceAMember.worktreePath]);
    assert.equal(await git(attachedB.worktreePath, ["rev-parse", "HEAD"]), committedSha);
    assert.equal(await readFile(join(attachedB.worktreePath, "feature.txt"), "utf8"), "committed on task branch\n");
    assert.equal(await readFile(join(serviceAMember.worktreePath, "keep-me.txt"), "utf8"), "untouched sibling\n");
  } finally {
    await env.cleanup();
  }
});

test("rewindTaskFolder rewinds clean repos to their checkpoint and skips dirty repos without discarding user edits", async () => {
  const env = await createFixtureEnv();
  try {
    const projectRoot = join(env.tempRoot, "rewind-suite");
    await mkdir(projectRoot, { recursive: true });
    const cleanRepo = await env.initRepo("rewind-suite/clean-repo");
    const dirtyRepo = await env.initRepo("rewind-suite/dirty-repo");
    const badRefRepo = await env.initRepo("rewind-suite/bad-ref-repo");

    await env.store.setTrackedRepositories({ workspacePath: projectRoot }, [
      { path: cleanRepo, name: "clean-repo" },
      { path: dirtyRepo, name: "dirty-repo" },
      { path: badRefRepo, name: "bad-ref-repo" },
    ]);

    const manifest = await env.manager.createTaskFolder({
      taskId: "task-rewind",
      workspacePath: projectRoot,
      branch: "t3/rewind-branch",
    });

    const cleanMember = manifest.repositories.find((m) => m.repositoryPath === cleanRepo)!;
    const dirtyMember = manifest.repositories.find((m) => m.repositoryPath === dirtyRepo)!;
    const badRefMember = manifest.repositories.find((m) => m.repositoryPath === badRefRepo)!;

    // Advance cleanRepo by a commit (working tree stays clean)
    await writeFile(join(cleanMember.worktreePath, "turn1.txt"), "turn 1 change\n", "utf8");
    await git(cleanMember.worktreePath, ["add", "turn1.txt"]);
    await git(cleanMember.worktreePath, ["commit", "-m", "Turn 1"]);
    const advancedCleanSha = await git(cleanMember.worktreePath, ["rev-parse", "HEAD"]);
    assert.notEqual(advancedCleanSha, cleanMember.baseCommit);

    // Advance dirtyRepo AND leave uncommitted user changes in its working tree
    await writeFile(join(dirtyMember.worktreePath, "turn1.txt"), "turn 1\n", "utf8");
    await git(dirtyMember.worktreePath, ["add", "turn1.txt"]);
    await git(dirtyMember.worktreePath, ["commit", "-m", "Turn 1 dirty"]);
    const dirtyCommitBefore = await git(dirtyMember.worktreePath, ["rev-parse", "HEAD"]);
    await writeFile(join(dirtyMember.worktreePath, "user-wip.txt"), "precious uncommitted edit\n", "utf8");

    const result = await rewindTaskFolder(
      {
        taskId: "task-rewind",
        workspacePath: projectRoot,
        targetRefs: {
          [badRefRepo]: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        },
      },
      { store: env.store, gitCommandProvider: gitProvider, worktreesRootDir: env.worktreesRootDir },
    );

    assert.equal(result.rewound.length, 1);
    assert.deepEqual(result.rewound[0], {
      name: "clean-repo",
      repositoryPath: cleanRepo,
      worktreePath: cleanMember.worktreePath,
      previousCommit: advancedCleanSha,
      targetCommit: cleanMember.baseCommit,
    });
    assert.equal(await git(cleanMember.worktreePath, ["rev-parse", "HEAD"]), cleanMember.baseCommit);
    await assert.rejects(stat(join(cleanMember.worktreePath, "turn1.txt")), { code: "ENOENT" });

    assert.equal(result.skipped.length, 2);
    const skippedDirty = result.skipped.find((s) => s.repositoryPath === dirtyRepo)!;
    assert.equal(skippedDirty.reasonCode, "dirty_worktree");
    assert.match(skippedDirty.reason, /uncommitted or untracked/u);
    assert.equal(await git(dirtyMember.worktreePath, ["rev-parse", "HEAD"]), dirtyCommitBefore);
    assert.equal(
      await readFile(join(dirtyMember.worktreePath, "user-wip.txt"), "utf8"),
      "precious uncommitted edit\n",
    );

    const skippedMissingRef = result.skipped.find((s) => s.repositoryPath === badRefRepo)!;
    assert.equal(skippedMissingRef.reasonCode, "missing_target_ref");
    assert.equal(badRefMember.worktreePath, skippedMissingRef.worktreePath);
  } finally {
    await env.cleanup();
  }
});

test("TaskFolderStore enforces strict workspaceIdentity?.trim() || workspacePath isolation across local and remote identities sharing a path", async () => {
  const env = await createFixtureEnv();
  try {
    const sharedPath = join(env.tempRoot, "shared-path", "app");
    const repoAlpha = await env.initRepo("shared-path/app/alpha");
    const repoBeta = await env.initRepo("shared-path/app/beta");
    const repoLocal = await env.initRepo("shared-path/app/local-only");

    const remoteAlpha = { workspacePath: sharedPath, workspaceIdentity: `remote:ssh:alpha:${sharedPath}` };
    const remoteBeta = { workspacePath: sharedPath, workspaceIdentity: `remote:ssh:beta:${sharedPath}` };
    const localTarget = { workspacePath: sharedPath };

    await env.store.setTrackedRepositories(remoteAlpha, [{ path: repoAlpha, name: "alpha" }]);
    await env.store.setTrackedRepositories(remoteBeta, [{ path: repoBeta, name: "beta" }]);
    await env.store.setTrackedRepositories(localTarget, [{ path: repoLocal, name: "local-only" }]);

    await env.store.setExclusions(remoteAlpha, ["ignore-alpha"]);
    await env.store.setExclusions(remoteBeta, ["ignore-beta"]);

    // Same taskId ("task-1") across all 3 identities must never collide or overwrite!
    const alphaManifest = await env.manager.createTaskFolder({
      taskId: "task-1",
      workspacePath: sharedPath,
      workspaceIdentity: remoteAlpha.workspaceIdentity,
      branch: "t3/alpha-branch",
    });
    const betaManifest = await env.manager.createTaskFolder({
      taskId: "task-1",
      workspacePath: sharedPath,
      workspaceIdentity: remoteBeta.workspaceIdentity,
      branch: "t3/beta-branch",
    });
    const localManifest = await env.manager.createTaskFolder({
      taskId: "task-1",
      workspacePath: sharedPath,
      branch: "t3/local-branch",
    });

    assert.notEqual(alphaManifest.rootPath, betaManifest.rootPath);
    assert.notEqual(alphaManifest.rootPath, localManifest.rootPath);
    assert.equal(alphaManifest.projectKey, remoteAlpha.workspaceIdentity);
    assert.equal(betaManifest.projectKey, remoteBeta.workspaceIdentity);
    assert.equal(localManifest.projectKey, sharedPath);

    // Every member repository inside a remote task folder carries an isolated repositoryIdentity.
    assert.equal(
      alphaManifest.repositories[0]?.repositoryIdentity,
      `${remoteAlpha.workspaceIdentity}::repo:${repoAlpha}`,
    );
    assert.equal(
      betaManifest.repositories[0]?.repositoryIdentity,
      `${remoteBeta.workspaceIdentity}::repo:${repoBeta}`,
    );
    assert.equal(localManifest.repositories[0]?.repositoryIdentity, repoLocal);

    assert.equal((await env.store.getTaskFolder(remoteAlpha, "task-1"))?.branch, "t3/alpha-branch");
    assert.equal((await env.store.getTaskFolder(remoteBeta, "task-1"))?.branch, "t3/beta-branch");
    assert.equal((await env.store.getTaskFolder(localTarget, "task-1"))?.branch, "t3/local-branch");

    assert.deepEqual(await env.store.getExclusions(remoteAlpha), ["ignore-alpha"]);
    assert.deepEqual(await env.store.getExclusions(remoteBeta), ["ignore-beta"]);
    assert.deepEqual(await env.store.getExclusions(localTarget), []);

    // Path lookup respects workspaceIdentity boundaries.
    assert.equal(await env.store.findTaskFolderByPath(alphaManifest.rootPath), null);
    assert.equal(
      (await env.store.findTaskFolderByPath(alphaManifest.rootPath, remoteAlpha.workspaceIdentity))?.branch,
      "t3/alpha-branch",
    );
    assert.equal(
      await env.store.findTaskFolderByPath(alphaManifest.rootPath, remoteBeta.workspaceIdentity),
      null,
    );

    // Deleting remoteAlpha's task-1 leaves remoteBeta and localTarget untouched.
    assert.equal(await env.store.deleteTaskFolder(remoteAlpha, "task-1"), true);
    assert.equal(await env.store.getTaskFolder(remoteAlpha, "task-1"), null);
    assert.equal((await env.store.getTaskFolder(remoteBeta, "task-1"))?.branch, "t3/beta-branch");
    assert.equal((await env.store.getTaskFolder(localTarget, "task-1"))?.branch, "t3/local-branch");
  } finally {
    await env.cleanup();
  }
});

test("runWorktreeLayout enforces fail-closed Host approval with SHA-256 commandHash verification and zero shell injection", async () => {
  const env = await createFixtureEnv();
  try {
    const projectRoot = await env.initRepo("layout-project");
    const markerFile = join(env.tempRoot, "layout-ran.json");
    const injectionProbe = join(env.tempRoot, "shell-injected.txt");
    const scriptPath = join(projectRoot, "layout-runner.mjs");

    await writeFile(
      scriptPath,
      [
        'import { writeFileSync } from "node:fs";',
        "writeFileSync(process.argv[2], JSON.stringify({",
        "  literalArg: process.argv[3],",
        "  branch: process.env.ORVLET_WORKTREE_BRANCH,",
        "  t3Branch: process.env.T3_WORKTREE_BRANCH,",
        "  inheritedGitDir: process.env.GIT_DIR ?? null,",
        "}));",
      ].join("\n"),
      "utf8",
    );
    await chmod(scriptPath, 0o755);

    const dangerousLiteralArg = `; touch "${injectionProbe}" && $(touch "${injectionProbe}")`;
    const layout: WorktreeLayoutConfig = worktreeLayoutConfigSchema.parse({
      create: {
        executable: process.execPath,
        args: [scriptPath, markerFile, dangerousLiteralArg],
      },
    });

    // Verify browser-safe SHA-256 hash matches Node's native crypto SHA-256 exactly.
    const nodeSha256 = createHash("sha256")
      .update(canonicalizeWorktreeLayoutConfig(layout))
      .digest("hex");
    assert.equal(computeWorktreeLayoutHash(layout), nodeSha256);

    const manifestStub = {
      workspacePath: projectRoot,
      rootPath: join(env.worktreesRootDir, "layout-wt"),
      projectPath: join(env.worktreesRootDir, "layout-wt"),
      branch: "t3/approved-layout",
      baseBranch: "main",
      repositories: [],
    };

    // 1. Refused without approval
    await assert.rejects(
      runWorktreeLayout({ layout, manifest: manifestStub }),
      WorktreeLayoutApprovalError,
    );
    await assert.rejects(stat(markerFile), { code: "ENOENT" });

    // 2. Refused when approved is false
    await assert.rejects(
      runWorktreeLayout({
        layout,
        manifest: manifestStub,
        approval: { approved: false, commandHash: nodeSha256 },
      }),
      WorktreeLayoutApprovalError,
    );

    // 3. Refused when commandHash mismatches (e.g. layout args modified after approval)
    const approvalForOriginal = createWorktreeLayoutApproval(layout, {
      approvedBy: "host-approval-dialog",
      approvalId: "grant-1",
    });
    const tamperedLayout: WorktreeLayoutConfig = {
      create: {
        executable: process.execPath,
        args: [scriptPath, markerFile, "tampered-arg"],
      },
    };
    await assert.rejects(
      runWorktreeLayout({
        layout: tamperedLayout,
        manifest: manifestStub,
        approval: approvalForOriginal,
      }),
      /commandHash does not match/u,
    );
    await assert.rejects(stat(markerFile), { code: "ENOENT" });

    // 4. Succeeds with matching explicit Host approval and never invokes a shell!
    const prevGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = "/tmp/should-be-scrubbed";
    try {
      const outcome = await runWorktreeLayout({
        layout,
        manifest: manifestStub,
        approval: approvalForOriginal,
      });
      assert.equal(outcome.executed, true);
      assert.equal(outcome.exitCode, 0);
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }

    const recorded = JSON.parse(await readFile(markerFile, "utf8")) as {
      literalArg: string;
      branch: string;
      t3Branch: string;
      inheritedGitDir: string | null;
    };
    assert.equal(recorded.literalArg, dangerousLiteralArg);
    assert.equal(recorded.branch, "t3/approved-layout");
    assert.equal(recorded.t3Branch, "t3/approved-layout");
    assert.equal(recorded.inheritedGitDir, null);
    await assert.rejects(stat(injectionProbe), { code: "ENOENT" });
  } finally {
    await env.cleanup();
  }
});
