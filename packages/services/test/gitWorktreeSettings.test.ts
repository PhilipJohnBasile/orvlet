// Worktree settings, continuing a task in a new worktree and cleanup safety (specs/worktrees.md).
// Real temporary repositories; the only remote is a local bare repository, so nothing uses the network.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { GitWorkflowSettings, ResolvedWorktreePreferences } from "@orvlet/shared";
import { resolveWorktreePreferences } from "@orvlet/shared";
import { createGitWorktreeService } from "../src/git/worktreeService.js";

const execFileAsync = promisify(execFile);
const DAY_MS = 24 * 60 * 60 * 1000;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

interface Ctx {
  base: string;
  repo: string;
  managedRoot: string;
}

async function withRepo(run: (ctx: Ctx) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-worktree-settings-")));
  const repo = join(base, "repo");
  const managedRoot = join(base, "data", "worktrees");
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "file.txt"), "line one\n");
    await writeFile(join(repo, "other.txt"), "other\n");
    await writeFile(join(repo, ".gitignore"), "ignored.log\nsecrets/\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    await run({ base, repo, managedRoot });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function serviceWith(ctx: Ctx, preferences: Partial<ResolvedWorktreePreferences> = {}, now?: () => Date) {
  return createGitWorktreeService({
    managedRoot: () => ctx.managedRoot,
    preferences: async () => preferences,
    ...(now ? { now } : {}),
  });
}

async function status(cwd: string): Promise<string> {
  return await git(cwd, "status", "--porcelain=v1", "--untracked-files=all");
}

test("uses the branch prefix setting and falls back when it is unusable", async () => {
  await withRepo(async (ctx) => {
    const custom = await serviceWith(ctx, { branchPrefix: "user/wt-" }).create({
      workspacePath: ctx.repo,
      title: "Add feature",
      taskId: "p1",
    });
    assert.equal(custom.branch, "user/wt-add-feature");
    const fallback = await serviceWith(ctx, { branchPrefix: "../bad" }).create({
      workspacePath: ctx.repo,
      title: "Add feature",
      taskId: "p2",
    });
    assert.equal(fallback.branch, "orvlet/add-feature");
    // Deleting a branch is allowed for the branch recorded for the worktree, whatever its prefix.
    const removed = await serviceWith(ctx).remove({
      workspacePath: ctx.repo,
      worktreePath: custom.worktreePath,
      deleteBranch: true,
    });
    assert.equal(removed.removed, true);
    assert.equal(removed.branchDeleted, true);
  });
});

test("creates worktrees in a chosen folder, keeps metadata in the default bucket and stays managed", async () => {
  await withRepo(async (ctx) => {
    const chosen = join(ctx.base, "my-worktrees");
    const service = serviceWith(ctx, { rootDirectory: chosen });
    const created = await service.create({ workspacePath: ctx.repo, title: "Elsewhere", taskId: "c1" });
    assert.ok(created.worktreePath.startsWith(await realpath(chosen)));
    const bucketName = created.worktreePath.split("/").at(-2)!;
    assert.match(bucketName, /^[0-9a-f]{16}$/);
    const metaFile = join(await realpath(ctx.managedRoot), bucketName, ".meta", "c1.json");
    assert.equal(JSON.parse(await readFile(metaFile, "utf8")).worktreePath, created.worktreePath);

    // Changing the folder back does not make the existing worktree unmanaged.
    const defaults = serviceWith(ctx);
    const listed = await defaults.list({ workspacePath: ctx.repo });
    const entry = listed.worktrees.find((item) => item.path === created.worktreePath);
    assert.equal(entry?.isManaged, true);
    assert.equal(entry?.metadata?.taskId, "c1");

    // A worktree Git knows about but that Orvlet did not record is not managed.
    const foreign = join(chosen, bucketName, "foreign");
    await git(ctx.repo, "worktree", "add", "-q", "-b", "foreign", foreign);
    const again = await defaults.list({ workspacePath: ctx.repo });
    assert.equal(again.worktrees.find((item) => item.path === (foreign))?.isManaged, false);
    const refused = await defaults.remove({ workspacePath: ctx.repo, worktreePath: foreign });
    assert.equal(refused.issue?.code, "not-managed");

    const removed = await defaults.remove({ workspacePath: ctx.repo, worktreePath: created.worktreePath });
    assert.equal(removed.removed, true);
    await assert.rejects(stat(metaFile));
  });
});

test("refuses a worktrees folder inside the repository", async () => {
  await withRepo(async (ctx) => {
    const service = serviceWith(ctx, { rootDirectory: join(ctx.repo, "nested") });
    await assert.rejects(service.create({ workspacePath: ctx.repo, taskId: "n1" }), /inside this repository/);
    await assert.rejects(stat(join(ctx.repo, "nested")));
  });
});

test("fetch before creating: fetched from a local remote, skipped without upstream, failure does not stop creation", async () => {
  await withRepo(async (ctx) => {
    const remote = join(ctx.base, "remote.git");
    await git(ctx.base, "init", "-q", "--bare", "-b", "main", remote);
    await git(ctx.repo, "remote", "add", "origin", remote);
    await git(ctx.repo, "push", "-q", "-u", "origin", "main");
    // Someone else pushes a commit to the remote.
    const other = join(ctx.base, "other");
    await git(ctx.base, "clone", "-q", remote, other);
    await git(other, "config", "user.name", "Other");
    await git(other, "config", "user.email", "other@example.invalid");
    await git(other, "config", "commit.gpgsign", "false");
    await writeFile(join(other, "remote.txt"), "from remote\n");
    await git(other, "add", ".");
    await git(other, "commit", "-q", "-m", "remote change");
    await git(other, "push", "-q", "origin", "main");
    const remoteHead = (await git(other, "rev-parse", "HEAD")).trim();

    const off = await serviceWith(ctx).create({ workspacePath: ctx.repo, taskId: "f0", baseRef: "origin/main" });
    assert.equal(off.fetch, undefined);
    assert.notEqual(off.baseCommit, remoteHead);

    const service = serviceWith(ctx, { fetchBeforeCreate: true });
    const fetched = await service.create({ workspacePath: ctx.repo, taskId: "f1", baseRef: "origin/main" });
    assert.equal(fetched.fetch?.status, "fetched");
    assert.equal(fetched.fetch?.remote, "origin");
    assert.equal(fetched.baseCommit, remoteHead);

    // A continuation never fetches (its base is the task's own HEAD).
    const carried = await service.create({ workspacePath: ctx.repo, taskId: "f2", carryUncommittedChanges: true });
    assert.equal(carried.fetch, undefined);

    await git(ctx.repo, "remote", "set-url", "origin", join(ctx.base, "missing.git"));
    const failed = await service.create({ workspacePath: ctx.repo, taskId: "f3", baseRef: "origin/main" });
    assert.equal(failed.fetch?.status, "failed");
    assert.ok((await stat(failed.worktreePath)).isDirectory());

    await git(ctx.repo, "switch", "-q", "-c", "local-only");
    const skipped = await service.create({ workspacePath: ctx.repo, taskId: "f4" });
    assert.equal(skipped.fetch?.status, "skipped");
  });
});

test("initialize submodules in new worktrees: skip, top level only and recursive, with legacy and per-project resolution (row 3054)", async () => {
  // Git refuses file-transport submodule clones by default; only this test's global config allows it.
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  try {
    await withRepo(async (ctx) => {
      const globalConfig = join(ctx.base, "fixture.gitconfig");
      await writeFile(globalConfig, "[protocol \"file\"]\n\tallow = always\n");
      process.env.GIT_CONFIG_GLOBAL = globalConfig;

      // A nested repository, a library that declares it, and the project that declares the library.
      const nested = join(ctx.base, "nested");
      await mkdir(nested, { recursive: true });
      await git(nested, "init", "-q", "-b", "main");
      await git(nested, "config", "user.name", "Test");
      await git(nested, "config", "user.email", "test@example.invalid");
      await git(nested, "config", "commit.gpgsign", "false");
      await writeFile(join(nested, "nested.txt"), "nested\n");
      await git(nested, "add", ".");
      await git(nested, "commit", "-q", "-m", "nested v1");

      const library = join(ctx.base, "library");
      await mkdir(library, { recursive: true });
      await git(library, "init", "-q", "-b", "main");
      await git(library, "config", "user.name", "Test");
      await git(library, "config", "user.email", "test@example.invalid");
      await git(library, "config", "commit.gpgsign", "false");
      await writeFile(join(library, "lib.txt"), "1\n");
      await git(library, "add", ".");
      await git(library, "commit", "-q", "-m", "library v1");
      await git(library, "config", "protocol.file.allow", "always");
      await git(library, "-c", "protocol.file.allow=always", "submodule", "add", "-q", nested, "inner");
      await git(library, "commit", "-q", "-m", "add nested");

      // The file protocol is allowed only in this test repository's own configuration.
      await git(ctx.repo, "config", "protocol.file.allow", "always");
      await git(ctx.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "vendor/lib");
      await git(ctx.repo, "commit", "-q", "-m", "add library");

      const off = await serviceWith(ctx).create({ workspacePath: ctx.repo, taskId: "s0" });
      assert.equal(off.submodules, undefined);
      await assert.rejects(stat(join(off.worktreePath, "vendor", "lib", "lib.txt")));

      const top = await serviceWith(ctx, { submoduleInit: "top-level" }).create({ workspacePath: ctx.repo, taskId: "s1" });
      assert.equal(top.submodules?.status, "initialized");
      assert.equal(top.submodules?.mode, "top-level");
      assert.equal(top.submodules?.count, 1);
      assert.equal(await readFile(join(top.worktreePath, "vendor", "lib", "lib.txt"), "utf8"), "1\n");
      // Top level only leaves the library's own submodule uninitialized.
      await assert.rejects(stat(join(top.worktreePath, "vendor", "lib", "inner", "nested.txt")));

      const recursive = await serviceWith(ctx, { submoduleInit: "recursive" }).create({ workspacePath: ctx.repo, taskId: "s2" });
      assert.equal(recursive.submodules?.status, "initialized");
      assert.equal(recursive.submodules?.mode, "recursive");
      assert.equal(recursive.submodules?.count, 1);
      assert.equal(await readFile(join(recursive.worktreePath, "vendor", "lib", "inner", "nested.txt"), "utf8"), "nested\n");

      // One resolver keeps the legacy boolean meaning and applies a project's choice.
      assert.equal(resolveWorktreePreferences(undefined).submoduleInit, "skip");
      assert.equal(resolveWorktreePreferences({ initSubmodulesForNewWorktrees: true }).submoduleInit, "recursive");
      assert.equal(resolveWorktreePreferences({ initSubmodulesForNewWorktrees: false }).submoduleInit, "skip");
      assert.equal(
        resolveWorktreePreferences({ initSubmodulesForNewWorktrees: true, submoduleInitForNewWorktrees: { mode: "skip" } }).submoduleInit,
        "skip",
      );
      const settings: GitWorkflowSettings = {
        submoduleInitForNewWorktrees: {
          mode: "recursive",
          projects: { [ctx.repo]: { mode: "skip" }, "/elsewhere": { mode: "top-level" }, "/inherit": { mode: "inherit" } },
        },
      };
      assert.equal(resolveWorktreePreferences(settings, ctx.repo).submoduleInit, "skip");
      assert.equal(resolveWorktreePreferences(settings, "/elsewhere").submoduleInit, "top-level");
      assert.equal(resolveWorktreePreferences(settings, "/inherit").submoduleInit, "recursive");
      assert.equal(resolveWorktreePreferences(settings, "/unknown").submoduleInit, "recursive");

      // Create applies the same resolved mode for the project that asked for the worktree.
      const projectService = createGitWorktreeService({
        managedRoot: () => ctx.managedRoot,
        preferences: async (project) =>
          resolveWorktreePreferences(settings, project ? project.workspaceIdentity?.trim() || project.workspacePath : undefined),
      });
      const projectSkipped = await projectService.create({ workspacePath: ctx.repo, taskId: "s3" });
      assert.equal(projectSkipped.submodules, undefined);

      const overridden: GitWorkflowSettings = {
        submoduleInitForNewWorktrees: { mode: "skip", projects: { [ctx.repo]: { mode: "recursive" } } },
      };
      const overriddenService = createGitWorktreeService({
        managedRoot: () => ctx.managedRoot,
        preferences: async (project) =>
          resolveWorktreePreferences(overridden, project ? project.workspaceIdentity?.trim() || project.workspacePath : undefined),
      });
      const projectRecursive = await overriddenService.create({ workspacePath: ctx.repo, taskId: "s4" });
      assert.equal(projectRecursive.submodules?.mode, "recursive");
      assert.equal(await readFile(join(projectRecursive.worktreePath, "vendor", "lib", "inner", "nested.txt"), "utf8"), "nested\n");

      const remoteIdentity = "remote:ssh:fixture:/same";
      const identitySettings: GitWorkflowSettings = {
        submoduleInitForNewWorktrees: { mode: "top-level", projects: { [ctx.repo]: { mode: "skip" }, [remoteIdentity]: { mode: "recursive" } } },
      };
      let admittedProject: { workspacePath: string; workspaceIdentity?: string } | undefined;
      const identityService = createGitWorktreeService({
        managedRoot: () => ctx.managedRoot,
        preferences: async (project) => {
          admittedProject = project;
          return resolveWorktreePreferences(identitySettings, project?.workspaceIdentity?.trim() || project?.workspacePath);
        },
      });
      const remoteCreated = await identityService.create({ workspacePath: ctx.repo, workspaceIdentity: ` ${remoteIdentity} `, taskId: "identity-remote" });
      assert.deepEqual(admittedProject, { workspacePath: ctx.repo, workspaceIdentity: remoteIdentity });
      assert.equal(remoteCreated.submodules?.mode, "recursive");
      assert.equal(await readFile(join(remoteCreated.worktreePath, "vendor/lib/inner/nested.txt"), "utf8"), "nested\n");
      const localCreated = await identityService.create({ workspacePath: ctx.repo, taskId: "identity-local" });
      assert.equal(localCreated.submodules, undefined, "same path without remote identity uses the local override");
    });
  } finally {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
  }
});

test("brings staged, unstaged and untracked changes without changing the source checkout", async () => {
  await withRepo(async (ctx) => {
    await writeFile(join(ctx.repo, "file.txt"), "line one\nstaged\n");
    await git(ctx.repo, "add", "file.txt");
    await writeFile(join(ctx.repo, "other.txt"), "other\nunstaged\n");
    await mkdir(join(ctx.repo, "new"));
    await writeFile(join(ctx.repo, "new", "untracked.txt"), "untracked\n");
    await writeFile(join(ctx.repo, "ignored.log"), "ignored\n");
    await symlink(join(ctx.repo, "file.txt"), join(ctx.repo, "link.txt"));
    const before = await status(ctx.repo);
    const headBefore = (await git(ctx.repo, "rev-parse", "HEAD")).trim();

    const service = serviceWith(ctx);
    const created = await service.create({
      workspacePath: ctx.repo,
      title: "Continue work",
      taskId: "carry",
      carryUncommittedChanges: true,
      continuedFrom: { sessionId: "ses-1", title: "  Original   task ", workspacePath: ctx.repo },
    });
    assert.equal(created.carriedChanges?.status, "carried");
    assert.equal(created.carriedChanges?.trackedFiles, 2);
    assert.deepEqual(created.carriedChanges?.copiedUntrackedFiles, ["new/untracked.txt"]);
    assert.deepEqual(
      created.carriedChanges?.skippedUntrackedFiles.map((item) => item.path),
      ["link.txt"],
    );
    assert.equal(created.baseCommit, headBefore);
    assert.equal(created.metadata.carriedChanges, true);
    assert.deepEqual(created.metadata.continuedFrom, { sessionId: "ses-1", title: "Original task", workspacePath: ctx.repo });

    // Same staged state in the worktree; ignored files are not brought.
    const worktreeStatus = await status(created.worktreePath);
    assert.match(worktreeStatus, /^M  file\.txt$/m);
    assert.match(worktreeStatus, /^ M other\.txt$/m);
    assert.match(worktreeStatus, /^\?\? new\/untracked\.txt$/m);
    await assert.rejects(stat(join(created.worktreePath, "ignored.log")));

    // The source checkout is unchanged: same status, same HEAD, empty stash list.
    assert.equal(await status(ctx.repo), before);
    assert.equal((await git(ctx.repo, "rev-parse", "HEAD")).trim(), headBefore);
    assert.equal((await git(ctx.repo, "stash", "list")).trim(), "");
    assert.equal(await readFile(join(ctx.repo, "other.txt"), "utf8"), "other\nunstaged\n");
  });
});

test("a continuation without carrying starts clean, and carrying is refused when it cannot be done safely", async () => {
  await withRepo(async (ctx) => {
    await writeFile(join(ctx.repo, "other.txt"), "dirty\n");
    const service = serviceWith(ctx);
    const clean = await service.create({ workspacePath: ctx.repo, taskId: "clean" });
    assert.equal(clean.carriedChanges, undefined);
    assert.equal((await status(clean.worktreePath)).trim(), "");

    await assert.rejects(
      service.create({ workspacePath: ctx.repo, taskId: "badbase", baseRef: "main", carryUncommittedChanges: true }),
      /starts at HEAD/,
    );

    // A merge in progress with a conflict: refused before anything is created.
    await git(ctx.repo, "checkout", "-q", "--", "other.txt");
    await git(ctx.repo, "switch", "-q", "-c", "side");
    await writeFile(join(ctx.repo, "file.txt"), "side\n");
    await git(ctx.repo, "commit", "-q", "-am", "side");
    await git(ctx.repo, "switch", "-q", "main");
    await writeFile(join(ctx.repo, "file.txt"), "main\n");
    await git(ctx.repo, "commit", "-q", "-am", "main");
    await git(ctx.repo, "merge", "side").catch(() => undefined);
    await assert.rejects(
      service.create({ workspacePath: ctx.repo, taskId: "merging", carryUncommittedChanges: true }),
      /merge is in progress/,
    );
    const listed = await service.list({ workspacePath: ctx.repo });
    assert.equal(listed.worktrees.some((entry) => entry.path.endsWith("/merging")), false);
    // Nothing to carry reports so.
    await git(ctx.repo, "merge", "--abort");
    const nothing = await service.create({ workspacePath: ctx.repo, taskId: "nothing", carryUncommittedChanges: true });
    assert.equal(nothing.carriedChanges?.status, "nothing-to-carry");
  });
});

test("cleanup offers only clean merged or old unchanged worktrees and never unmerged or dirty work", async () => {
  await withRepo(async (ctx) => {
    let clock = new Date("2026-01-01T00:00:00Z");
    const service = serviceWith(ctx, {}, () => clock);
    const make = async (taskId: string) => await service.create({ workspacePath: ctx.repo, title: taskId, taskId });
    const commitIn = async (path: string, file: string) => {
      await writeFile(join(path, file), `${file}\n`);
      await git(path, "add", file);
      await git(path, "commit", "-q", "-m", `add ${file}`);
    };

    const merged = await make("merged");
    await commitIn(merged.worktreePath, "merged.txt");
    await git(ctx.repo, "merge", "-q", "--no-ff", "--no-edit", merged.branch);

    const unmerged = await make("unmerged");
    await commitIn(unmerged.worktreePath, "unmerged.txt");

    const dirty = await make("dirty");
    await commitIn(dirty.worktreePath, "dirty.txt");
    await git(ctx.repo, "merge", "-q", "--no-ff", "--no-edit", dirty.branch);
    await writeFile(join(dirty.worktreePath, "file.txt"), "changed\n");

    const untracked = await make("untracked");
    await writeFile(join(untracked.worktreePath, "scratch.txt"), "scratch\n");

    const locked = await make("locked");
    await git(ctx.repo, "worktree", "lock", locked.worktreePath);

    const running = await make("running");
    const oldUnchanged = await make("old-unchanged");
    const ignored = await make("ignored");
    await mkdir(join(ignored.worktreePath, "secrets"));
    await writeFile(join(ignored.worktreePath, "secrets", "token.json"), "{}\n");

    // Two worktrees holding the same unmerged commit do not make each other "merged".
    const stacked = await make("stacked");
    await commitIn(stacked.worktreePath, "stacked.txt");
    const stackedChild = await make("stacked-child");
    await git(stackedChild.worktreePath, "reset", "-q", "--hard", stacked.branch);

    clock = new Date(clock.getTime() + 3 * DAY_MS);
    const recent = await make("recent");
    clock = new Date(clock.getTime() + 5 * DAY_MS);

    const listed = await service.listCleanupCandidates({
      workspacePath: ctx.repo,
      olderThanDays: 7,
      excludePaths: [running.worktreePath],
    });
    const candidatePaths = listed.candidates.map((entry) => entry.path).sort();
    assert.deepEqual(candidatePaths, [merged.worktreePath, oldUnchanged.worktreePath].sort());
    assert.equal(listed.candidates.find((entry) => entry.path === merged.worktreePath)?.reason, "merged");
    assert.equal(listed.candidates.find((entry) => entry.path === oldUnchanged.worktreePath)?.reason, "unchanged");
    const keptReason = (path: string) => listed.kept.find((entry) => entry.path === path)?.reason ?? "";
    assert.match(keptReason(unmerged.worktreePath), /not on any other branch/);
    assert.match(keptReason(dirty.worktreePath), /uncommitted or untracked/);
    assert.match(keptReason(untracked.worktreePath), /uncommitted or untracked/);
    assert.match(keptReason(ignored.worktreePath), /1 ignored Git path/);
    assert.match(keptReason(locked.worktreePath), /locked/);
    assert.match(keptReason(running.worktreePath), /live task is using this worktree/);
    assert.match(keptReason(recent.worktreePath), /less than 7 days/);
    assert.match(keptReason(stacked.worktreePath), /not on any other branch/);
    assert.match(keptReason(stackedChild.worktreePath), /not on any other branch/);

    // Between listing and removal, the merged worktree gets a new unmerged commit: it is skipped.
    await commitIn(merged.worktreePath, "late.txt");
    const result = await service.cleanup({
      workspacePath: ctx.repo,
      olderThanDays: 7,
      excludePaths: [running.worktreePath],
      worktreePaths: [merged.worktreePath, oldUnchanged.worktreePath, unmerged.worktreePath, dirty.worktreePath, ignored.worktreePath],
    });
    assert.deepEqual(result.removed, [oldUnchanged.worktreePath]);
    assert.deepEqual(
      result.skipped.map((entry) => entry.path).sort(),
      [merged.worktreePath, unmerged.worktreePath, dirty.worktreePath, ignored.worktreePath].sort(),
    );
    assert.equal(result.failed.length, 0);
    // Everything that was not removed is intact, and branches are always kept.
    assert.ok((await stat(join(merged.worktreePath, "late.txt"))).isFile());
    assert.equal(await readFile(join(dirty.worktreePath, "file.txt"), "utf8"), "changed\n");
    assert.ok((await stat(join(unmerged.worktreePath, "unmerged.txt"))).isFile());
    assert.equal(await readFile(join(ignored.worktreePath, "secrets", "token.json"), "utf8"), "{}\n");
    await assert.rejects(stat(oldUnchanged.worktreePath));
    assert.equal((await git(ctx.repo, "branch", "--list", oldUnchanged.branch)).trim().replace(/^\*?\s*/, ""), oldUnchanged.branch);
  });
});

test("a candidate that became dirty after the list was shown is not removed", async () => {
  await withRepo(async (ctx) => {
    let clock = new Date("2026-01-01T00:00:00Z");
    const service = serviceWith(ctx, {}, () => clock);
    const created = await service.create({ workspacePath: ctx.repo, taskId: "late-dirty" });
    clock = new Date(clock.getTime() + 30 * DAY_MS);
    const listed = await service.listCleanupCandidates({ workspacePath: ctx.repo, olderThanDays: 7 });
    assert.deepEqual(listed.candidates.map((entry) => entry.path), [created.worktreePath]);
    await writeFile(join(created.worktreePath, "notes.txt"), "keep me\n");
    const result = await service.cleanup({ workspacePath: ctx.repo, olderThanDays: 7, worktreePaths: [created.worktreePath] });
    assert.deepEqual(result.removed, []);
    assert.match(result.skipped[0]?.reason ?? "", /uncommitted or untracked/);
    assert.equal(await readFile(join(created.worktreePath, "notes.txt"), "utf8"), "keep me\n");
    // The checkout the request comes from is never offered.
    const fromInside = await service.listCleanupCandidates({ workspacePath: created.worktreePath, olderThanDays: 1 });
    assert.equal(fromInside.candidates.length, 0);
  });
});

test("row 3054: actual managed recursive path rejects nested ext transport despite permissive user config", async () => {
  await withRepo(async (ctx) => {
    const config = join(ctx.base, "permissive.gitconfig");
    const previous = process.env.GIT_CONFIG_GLOBAL;
    await writeFile(config, "[protocol \"file\"]\n allow = always\n[protocol \"ext\"]\n allow = always\n");
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      const library = join(ctx.base, "hostile-library");
      const marker = join(ctx.base, "must-not-execute");
      const script = join(ctx.base, "ext-helper");
      await writeFile(script, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o700 });
      await mkdir(library);
      await git(library, "init", "-q", "-b", "main");
      await git(library, "config", "user.name", "Test");
      await git(library, "config", "user.email", "test@example.invalid");
      await git(library, "config", "commit.gpgsign", "false");
      await writeFile(join(library, "lib.txt"), "library\n");
      await git(library, "add", ".");
      await git(library, "commit", "-qm", "library root");
      const pointer = (await git(library, "rev-parse", "HEAD")).trim();
      await writeFile(join(library, ".gitmodules"), `[submodule "inner"]\n path = inner\n url = ext::${script}\n`);
      await git(library, "add", ".gitmodules");
      await git(library, "update-index", "--add", "--cacheinfo", `160000,${pointer},inner`);
      await git(library, "commit", "-qm", "nested ext declaration");
      await git(ctx.repo, "submodule", "add", "-q", library, "vendor/lib");
      await git(ctx.repo, "commit", "-qam", "library with hostile descendant");
      const created = await serviceWith(ctx, { submoduleInit: "recursive" }).create({ workspacePath: ctx.repo, taskId: "nested-ext" });
      assert.equal(created.submodules?.status, "failed");
      assert.match(created.submodules?.message ?? "", /transport .ext. not allowed/iu);
      assert.equal(await readFile(join(created.worktreePath, "vendor/lib/lib.txt"), "utf8"), "library\n");
      await assert.rejects(stat(marker));
      assert.ok((await stat(created.worktreePath)).isDirectory());
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });
});
