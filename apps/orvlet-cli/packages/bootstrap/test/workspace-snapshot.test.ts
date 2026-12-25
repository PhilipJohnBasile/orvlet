// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workspace-snapshot.test.ts
// Working-tree snapshots of interrupted turns (specs/interrupted-turns.md): real Git repositories in
// a temporary folder. A snapshot holds tracked changes and untracked, not ignored files, never
// touches the user's index, refs or working tree, and a restore is exact and can be undone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  WorkspaceRestoreRefusedError,
  captureWorkspaceSnapshot,
  diffWorkspaceSnapshots,
  WorkspaceSnapshotRefusedError,
  applyWorkspaceRestore,
  pinWorkspaceSnapshot,
  planWorkspaceRestore,
  pruneWorkspaceSnapshotRefs,
  resetGitExecutableForTests,
  restoreWorkspaceSnapshot,
  unpinWorkspaceSnapshots,
} from "../src/orvlet-protocol/workspace-snapshot.ts";

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });

async function repo() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-snapshot-test-")));
  gitIn(root, "init", "-q", "-b", "main");
  await writeFile(join(root, "tracked.txt"), "v1\n");
  await writeFile(join(root, ".gitignore"), "ignored.log\n");
  gitIn(root, "add", ".");
  gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "init");
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const state = (root: string) => ({
  status: gitIn(root, "status", "--porcelain"),
  refs: gitIn(root, "for-each-ref"),
  head: gitIn(root, "rev-parse", "HEAD"),
  staged: gitIn(root, "diff", "--cached", "--name-only"),
});

test("a snapshot holds tracked changes and untracked files and changes nothing the user sees", async () => {
  const { root, cleanup } = await repo();
  try {
    await writeFile(join(root, "tracked.txt"), "v2 (unstaged)\n");
    await writeFile(join(root, "new.txt"), "new file\n");
    await writeFile(join(root, "ignored.log"), "ignored\n");
    await writeFile(join(root, "staged.txt"), "staged\n");
    gitIn(root, "add", "staged.txt");
    const before = state(root);

    const snapshot = await captureWorkspaceSnapshot(root);
    assert.ok(snapshot);
    assert.deepEqual(state(root), before, "status, refs, HEAD and the index are unchanged");
    assert.equal(gitIn(root, "show", `${snapshot.commit}:tracked.txt`), "v2 (unstaged)\n");
    assert.equal(gitIn(root, "show", `${snapshot.commit}:new.txt`), "new file\n");
    assert.equal(gitIn(root, "show", `${snapshot.commit}:staged.txt`), "staged\n");
    assert.throws(() => gitIn(root, "show", `${snapshot.commit}:ignored.log`), "ignored files are left out");
    assert.equal(gitIn(root, "rev-parse", `${snapshot.commit}^`).trim(), before.head.trim(), "HEAD is the parent");
    assert.equal(await captureWorkspaceSnapshot(tmpdir()), null, "not a Git work tree");
  } finally {
    await cleanup();
  }
});

test("restore puts the files back exactly and can be undone", async () => {
  const { root, cleanup } = await repo();
  try {
    await writeFile(join(root, "draft.txt"), "draft\n");
    const start = (await captureWorkspaceSnapshot(root))!;
    // The "crash" left a changed tracked file, a new file and a deleted draft.
    await writeFile(join(root, "tracked.txt"), "half-written\n");
    await writeFile(join(root, "created.txt"), "created by the turn\n");
    await rm(join(root, "draft.txt"));
    const crash = (await captureWorkspaceSnapshot(root))!;
    assert.deepEqual(
      (await diffWorkspaceSnapshots(root, start.commit, crash.commit, "")).sort((a, b) => a.path.localeCompare(b.path)),
      [
        { path: "created.txt", status: "added" },
        { path: "draft.txt", status: "deleted" },
        { path: "tracked.txt", status: "modified" },
      ],
    );
    const headBefore = state(root);

    const restored = await restoreWorkspaceSnapshot(root, start.commit);
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "v1\n");
    assert.equal(existsSync(join(root, "created.txt")), false);
    assert.equal(await readFile(join(root, "draft.txt"), "utf8"), "draft\n");
    assert.equal(gitIn(root, "diff", "--cached", "--name-only"), headBefore.staged, "the index is unchanged");
    assert.equal(gitIn(root, "rev-parse", "HEAD"), headBefore.head);
    assert.equal(gitIn(root, "for-each-ref"), headBefore.refs);

    await restoreWorkspaceSnapshot(root, restored.undo.commit);
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "half-written\n");
    assert.equal(await readFile(join(root, "created.txt"), "utf8"), "created by the turn\n");
    assert.equal(existsSync(join(root, "draft.txt")), false);
  } finally {
    await cleanup();
  }
});

test("a restore that would overwrite a file the snapshot could not hold writes nothing", async () => {
  const { root, cleanup } = await repo();
  try {
    await writeFile(join(root, "notes.txt"), "small\n");
    const start = (await captureWorkspaceSnapshot(root))!;
    // notes.txt becomes ignored: the current snapshot cannot hold it, so restoring would overwrite it.
    await writeFile(join(root, ".gitignore"), "ignored.log\nnotes.txt\n");
    await writeFile(join(root, "notes.txt"), "precious edit\n");
    await writeFile(join(root, "tracked.txt"), "changed\n");
    await assert.rejects(restoreWorkspaceSnapshot(root, start.commit), (error: unknown) => {
      assert.ok(error instanceof WorkspaceRestoreRefusedError);
      assert.match(error.message, /Nothing was restored: .*notes\.txt/u);
      return true;
    });
    assert.equal(await readFile(join(root, "notes.txt"), "utf8"), "precious edit\n");
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "changed\n");
  } finally {
    await cleanup();
  }
});

test("a project in a subfolder of a larger repository: nothing outside it is snapshotted, restored or undone", async () => {
  const { root, cleanup } = await repo();
  try {
    const app = join(root, "packages", "app");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(app, { recursive: true }));
    await writeFile(join(app, "a.txt"), "app v1\n");
    await writeFile(join(root, "lib.txt"), "lib v1\n");
    gitIn(root, "add", ".");
    gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "monorepo");
    // Someone else's work outside the project, before the turn.
    await writeFile(join(root, "lib.txt"), "lib: someone else's edit\n");
    await writeFile(join(root, "outside-new.txt"), "someone else's new file\n");

    const start = (await captureWorkspaceSnapshot(app))!;
    assert.equal(start.scope, "packages/app");
    assert.throws(() => gitIn(root, "show", `${start.commit}:outside-new.txt`), "untracked files outside are not hashed");
    assert.equal(gitIn(root, "show", `${start.commit}:lib.txt`), "lib v1\n", "outside paths keep the index state");

    // The interrupted turn changes the project; meanwhile more changes happen outside it.
    await writeFile(join(app, "a.txt"), "app half-written\n");
    await writeFile(join(app, "created.txt"), "made by the turn\n");
    await writeFile(join(root, "lib.txt"), "lib: another edit during the turn\n");
    await writeFile(join(root, "outside-later.txt"), "created outside during the turn\n");
    gitIn(root, "add", "outside-later.txt");
    const stagedOutside = gitIn(root, "diff", "--cached", "--name-only");

    const crash = (await captureWorkspaceSnapshot(app))!;
    assert.deepEqual(
      (await diffWorkspaceSnapshots(root, start.commit, crash.commit, start.scope)).map((c) => c.path).sort(),
      ["packages/app/a.txt", "packages/app/created.txt"],
      "only project paths differ",
    );

    const outside = async () => ({
      lib: await readFile(join(root, "lib.txt"), "utf8"),
      newFile: await readFile(join(root, "outside-new.txt"), "utf8"),
      later: await readFile(join(root, "outside-later.txt"), "utf8"),
      staged: gitIn(root, "diff", "--cached", "--name-only"),
    });
    const before = await outside();
    const restored = await restoreWorkspaceSnapshot(app, start.commit, { root, scope: start.scope });
    assert.equal(await readFile(join(app, "a.txt"), "utf8"), "app v1\n");
    assert.equal(existsSync(join(app, "created.txt")), false);
    assert.deepEqual(await outside(), before, "Restore touched nothing outside the project");
    assert.equal(before.staged, stagedOutside);

    await restoreWorkspaceSnapshot(app, restored.undo.commit, { root, scope: start.scope });
    assert.equal(await readFile(join(app, "a.txt"), "utf8"), "app half-written\n");
    assert.equal(await readFile(join(app, "created.txt"), "utf8"), "made by the turn\n");
    assert.deepEqual(await outside(), before, "Undo touched nothing outside the project");

    // A restore for another scope is refused before anything is written.
    await assert.rejects(restoreWorkspaceSnapshot(app, start.commit, { root, scope: "packages/other" }), WorkspaceRestoreRefusedError);
    assert.equal(await readFile(join(app, "a.txt"), "utf8"), "app half-written\n");
  } finally {
    await cleanup();
  }
});

test("snapshot refs live in a private namespace and leave branches alone", async () => {
  const { root, cleanup } = await repo();
  try {
    const heads = gitIn(root, "for-each-ref", "refs/heads", "refs/tags");
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    await pinWorkspaceSnapshot(root, "refs/orvlet/snapshots/s1/turn-start", snapshot.commit);
    assert.equal(gitIn(root, "rev-parse", "refs/orvlet/snapshots/s1/turn-start").trim(), snapshot.commit);
    assert.equal(gitIn(root, "for-each-ref", "refs/heads", "refs/tags"), heads);
    await unpinWorkspaceSnapshots(root, ["refs/orvlet/snapshots/s1/turn-start", "refs/orvlet/snapshots/s1/undo"]);
    assert.equal(gitIn(root, "for-each-ref", "refs/orvlet"), "");
  } finally {
    await cleanup();
  }
});

// ── Regression tests from the second review (verify-p2fix probes) ──

async function outsideVictim() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-victim-")));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("a link that leads out of the project is never followed by Restore", async () => {
  for (const variant of ["swapped folder", "skip-worktree", "assume-unchanged", "ignored skip-worktree", "staged"] as const) {
    const { root, cleanup } = await repo();
    const victim = await outsideVictim();
    try {
      const project = join(root, "proj");
      await mkdir(join(project, "d"), { recursive: true });
      await writeFile(join(project, "keep"), "K");
      if (variant === "swapped folder") await writeFile(join(project, "d", "x"), "X0");
      if (variant === "ignored skip-worktree") await writeFile(join(project, ".gitignore"), "d\n");
      gitIn(root, "add", "-A");
      gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "p");
      await writeFile(join(victim.dir, "x"), "VICTIM");
      await writeFile(join(victim.dir, "y"), "VICTIM");
      const snapshot = (await captureWorkspaceSnapshot(project))!;
      if (variant !== "swapped folder") {
        await mkdir(join(project, "d"), { recursive: true });
        await writeFile(join(project, "d", "y"), "t");
        gitIn(root, "add", "-f", "proj/d/y");
        if (variant === "skip-worktree" || variant === "ignored skip-worktree") gitIn(root, "update-index", "--skip-worktree", "proj/d/y");
        if (variant === "assume-unchanged") gitIn(root, "update-index", "--assume-unchanged", "proj/d/y");
      }
      await rm(join(project, "d"), { recursive: true, force: true });
      await symlink(victim.dir, join(project, "d"));
      await restoreWorkspaceSnapshot(project, snapshot.commit, snapshot).catch((error: unknown) => {
        assert.ok(error instanceof WorkspaceRestoreRefusedError, String(error));
        assert.match(error.message, /lead outside the project folder through a link|could not be saved first/u);
      });
      assert.equal(await readFile(join(victim.dir, "x"), "utf8"), "VICTIM", `${variant}: x intact`);
      assert.equal(await readFile(join(victim.dir, "y"), "utf8"), "VICTIM", `${variant}: y intact`);
    } finally {
      await cleanup();
      await victim.cleanup();
    }
  }
});

test("no user hook runs during capture, pin, restore, undo or unpin", async () => {
  const { root, cleanup } = await repo();
  const log = join(root, "..", `hooklog-${Date.now()}`);
  try {
    for (const hook of ["reference-transaction", "post-checkout", "post-index-change", "pre-commit", "post-commit"]) {
      await writeFile(join(root, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> ${log}\n`);
      await chmod(join(root, ".git", "hooks", hook), 0o755);
    }
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    await pinWorkspaceSnapshot(root, "refs/orvlet/snapshots/s1/turn-start", snapshot.commit);
    await writeFile(join(root, "tracked.txt"), "changed\n");
    const restored = await restoreWorkspaceSnapshot(root, snapshot.commit);
    await restoreWorkspaceSnapshot(root, restored.undo.commit);
    await unpinWorkspaceSnapshots(root, ["refs/orvlet/snapshots/s1/turn-start"]);
    assert.equal(existsSync(log), false, existsSync(log) ? await readFile(log, "utf8") : "");
  } finally {
    await rm(log, { force: true });
    await cleanup();
  }
});

// ── Third review (probe5-exec, probe5b-which, probe6-fs) ──

async function markerProgram(dir: string, name: string, marker: string) {
  const path = join(dir, `${name}.sh`);
  await writeFile(path, `#!/bin/sh\necho ${name} >> ${marker}\ncat\n`);
  await chmod(path, 0o755);
  return path;
}

test("a repository that names programs Git would run gets no snapshot, and the program never runs", async () => {
  const cases: Array<[string, (root: string, program: string) => Promise<void>]> = [
    ["filter clean", async (root, program) => {
      gitIn(root, "config", "filter.evil.clean", program);
      await writeFile(join(root, ".gitattributes"), "*.txt filter=evil\n");
    }],
    ["filter process", async (root, program) => {
      gitIn(root, "config", "filter.Proc.process", program);
      await writeFile(join(root, ".gitattributes"), "*.txt filter=Proc\n");
    }],
    ["filter named x=y", async (root, program) => {
      gitIn(root, "config", "filter.x=y.clean", program);
      await writeFile(join(root, ".gitattributes"), "*.txt filter=x=y\n");
    }],
    ["filter through includeIf onbranch", async (root, program) => {
      const include = join(root, "..", `inc-${Date.now()}.cfg`);
      await writeFile(include, `[filter "b"]\n  clean = ${program}\n`);
      gitIn(root, "config", "includeIf.onbranch:main.path", include);
      await writeFile(join(root, ".gitattributes"), "*.txt filter=b\n");
    }],
    ["diff textconv", async (root, program) => gitIn(root, "config", "diff.tc.textconv", program) && undefined],
    ["fsmonitor", async (root, program) => gitIn(root, "config", "core.fsmonitor", program) && undefined],
    ["gpg program", async (root, program) => {
      gitIn(root, "config", "commit.gpgSign", "true");
      gitIn(root, "config", "gpg.program", program);
    }],
  ];
  for (const [label, configure] of cases) {
    const { root, cleanup } = await repo();
    const marker = join(root, "..", `marker-${Date.now()}-${Math.random()}`);
    try {
      const program = await markerProgram(join(root, ".."), `p${Date.now()}`, marker);
      await configure(root, program);
      await writeFile(join(root, "tracked.txt"), "changed\n");
      await assert.rejects(captureWorkspaceSnapshot(root), (error: unknown) => {
        assert.ok(error instanceof WorkspaceSnapshotRefusedError, `${label}: ${String(error)}`);
        assert.match(error.message, /names programs Git would run/u);
        return true;
      });
      await assert.rejects(restoreWorkspaceSnapshot(root, "HEAD"), WorkspaceRestoreRefusedError, label);
      assert.equal(existsSync(marker), false, `${label}: the program never ran`);
    } finally {
      await rm(marker, { force: true });
      await cleanup();
    }
  }
});

test("global and system Git configuration do not apply, and inherited GIT_* variables are ignored", async () => {
  const { root, cleanup } = await repo();
  const other = await repo();
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-home-")));
  const marker = join(home, "marker");
  const saved = { HOME: process.env.HOME, GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
  try {
    // A global filter (as Git LFS installs) named by the repository's attributes never runs.
    const program = await markerProgram(home, "global", marker);
    await writeFile(join(home, ".gitconfig"), `[filter "lfs"]\n  clean = ${program}\n  smudge = ${program}\n  process = ${program}\n  required = true\n`);
    process.env.HOME = home;
    await writeFile(join(root, ".gitattributes"), "*.bin filter=lfs\n");
    await writeFile(join(root, "data.bin"), "raw bytes\n");
    // A foreign repository and index in the environment are ignored.
    process.env.GIT_DIR = join(other.root, ".git");
    process.env.GIT_WORK_TREE = other.root;
    process.env.GIT_INDEX_FILE = join(other.root, ".git", "index");
    const otherIndex = await readFile(join(other.root, ".git", "index"));
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    assert.equal(snapshot.root, root, "the project's own repository");
    await writeFile(join(root, "data.bin"), "changed\n");
    await restoreWorkspaceSnapshot(root, snapshot.commit, snapshot);
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    delete process.env.GIT_INDEX_FILE;
    assert.equal(gitIn(root, "show", `${snapshot.commit}:data.bin`), "raw bytes\n", "stored as exact bytes");
    assert.equal(await readFile(join(root, "data.bin"), "utf8"), "raw bytes\n");
    assert.equal(existsSync(marker), false, "the global filter program never ran");
    assert.deepEqual(await readFile(join(other.root, ".git", "index")), otherIndex, "the foreign index is untouched");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
    await other.cleanup();
    await cleanup();
  }
});

test("restoring never replaces what the undo point does not hold (a parent that is now a file)", async () => {
  for (const variant of ["oversized untracked file", "ignored file", "ignored dangling link"] as const) {
    const { root, cleanup } = await repo();
    try {
      await mkdir(join(root, "x"), { recursive: true });
      await writeFile(join(root, "x", "y"), "Y0");
      gitIn(root, "add", "-A");
      gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "x");
      const snapshot = (await captureWorkspaceSnapshot(root))!;
      await rm(join(root, "x"), { recursive: true });
      if (variant === "oversized untracked file") {
        await writeFile(join(root, "x"), "BIG");
        await import("node:fs/promises").then(({ truncate }) => truncate(join(root, "x"), 21 * 1024 * 1024));
      } else {
        await writeFile(join(root, ".gitignore"), "ignored.log\nx\n");
        if (variant === "ignored file") await writeFile(join(root, "x"), "SECRET=1");
        else await symlink(join(root, "does-not-exist"), join(root, "x"));
      }
      await assert.rejects(restoreWorkspaceSnapshot(root, snapshot.commit, snapshot), (error: unknown) => {
        assert.ok(error instanceof WorkspaceRestoreRefusedError, `${variant}: ${String(error)}`);
        assert.match(error.message, /could not be saved first.*: x$/u);
        return true;
      });
      const info = await import("node:fs/promises").then(({ lstat }) => lstat(join(root, "x")));
      assert.equal(info.isDirectory(), false, `${variant}: x was not replaced`);
    } finally {
      await cleanup();
    }
  }
});

test("a folder swapped for an outside link after planning is refused, not followed", async () => {
  const { root, cleanup } = await repo();
  const victim = await outsideVictim();
  try {
    const project = join(root, "proj");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "keep"), "K");
    gitIn(root, "add", "-A");
    gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "p");
    const snapshot = (await captureWorkspaceSnapshot(project))!;
    await mkdir(join(project, "d"));
    await writeFile(join(project, "d", "x"), "agent-made");
    await writeFile(join(victim.dir, "x"), "VICTIM");
    const plan = await planWorkspaceRestore(project, snapshot.commit, snapshot);
    assert.deepEqual(plan.changes, [{ path: "proj/d/x", status: "deleted" }]);
    await rm(join(project, "d"), { recursive: true });
    await symlink(victim.dir, join(project, "d"));
    await assert.rejects(applyWorkspaceRestore(plan), /lead outside the project folder through a link/u);
    assert.equal(await readFile(join(victim.dir, "x"), "utf8"), "VICTIM");
  } finally {
    await cleanup();
    await victim.cleanup();
  }
});

test("a captured link to a folder inside the project is not a false block", async () => {
  const { root, cleanup } = await repo();
  try {
    await mkdir(join(root, "real"), { recursive: true });
    await writeFile(join(root, "real", "f"), "F0");
    await symlink("real", join(root, "alias"));
    gitIn(root, "add", "-A");
    gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "l");
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    await writeFile(join(root, "real", "f"), "F1");
    await writeFile(join(root, "real", "new"), "N");
    await restoreWorkspaceSnapshot(root, snapshot.commit, snapshot);
    assert.equal(await readFile(join(root, "real", "f"), "utf8"), "F0");
    assert.equal(existsSync(join(root, "real", "new")), false);
    assert.equal(await import("node:fs/promises").then(({ readlink }) => readlink(join(root, "alias"))), "real");
  } finally {
    await cleanup();
  }
});

test("an empty nested repository is skipped, not a failure; glob characters in the folder are literal", async () => {
  const { root, cleanup } = await repo();
  try {
    const project = join(root, "p[r]*");
    await mkdir(join(root, "pr"), { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "a"), "A0");
    await writeFile(join(root, "pr", "a"), "PR0");
    gitIn(root, "add", "-A");
    gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "g");
    const snapshot = (await captureWorkspaceSnapshot(project))!;
    await mkdir(join(project, "nested"), { recursive: true });
    await writeFile(join(project, "nested", "f"), "NF");
    gitIn(join(project, "nested"), "init", "-q");
    const withNested = await captureWorkspaceSnapshot(project);
    assert.ok(withNested, "the snapshot does not fail");
    assert.deepEqual(withNested.skippedFiles, ["p[r]*/nested/"]);
    await writeFile(join(project, "a"), "A1");
    await writeFile(join(root, "pr", "a"), "PR1");
    await restoreWorkspaceSnapshot(project, snapshot.commit, snapshot);
    assert.equal(await readFile(join(project, "a"), "utf8"), "A0");
    assert.equal(await readFile(join(root, "pr", "a"), "utf8"), "PR1", "pr/ does not match p[r]* literally");
    assert.equal(await readFile(join(project, "nested", "f"), "utf8"), "NF");
  } finally {
    await cleanup();
  }
});

test("git errors name the command, and old snapshot refs expire", async () => {
  const { root, cleanup } = await repo();
  try {
    await assert.rejects(pinWorkspaceSnapshot(root, "refs/orvlet/snapshots/bad..name", "HEAD"), /^Error: git update-ref failed/u);
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    await pinWorkspaceSnapshot(root, "refs/orvlet/snapshots/old/turn-start", snapshot.commit);
    assert.deepEqual(await pruneWorkspaceSnapshotRefs(root), [], "a fresh snapshot is kept");
    assert.deepEqual(await pruneWorkspaceSnapshotRefs(root, Date.now() + 15 * 24 * 3600 * 1000), [
      "refs/orvlet/snapshots/old/turn-start",
    ]);
    assert.equal(gitIn(root, "for-each-ref", "refs/orvlet"), "");
  } finally {
    await cleanup();
  }
});

// ── Fourth review (probe8-failopen, probe9-racy-undo, probe10-unignore) ──

test("the configuration check fails closed, covers worktree configuration, and counts any command value", async () => {
  const cases: Array<[string, (root: string, program: string) => Promise<void>, RegExp]> = [
    ["output over the limit", async (root, program) => {
      gitIn(root, "config", "filter.evil.clean", program);
      await writeFile(join(root, ".gitattributes"), "*.txt filter=evil\n");
      const big = join(root, "..", `big-${Date.now()}.cfg`);
      // Matching keys whose values exceed the 64 MiB output limit of the check.
      const chunk = "x".repeat(8 * 1024 * 1024);
      await writeFile(big, Array.from({ length: 9 }, (_, i) => `[filter "pad${i}"]\n\tclean = ${chunk}\n`).join(""));
      gitIn(root, "config", "include.path", big);
    }, /could not be checked/u],
    ["worktree configuration", async (root, program) => {
      gitIn(root, "config", "extensions.worktreeConfig", "true");
      gitIn(root, "config", "--worktree", "filter.w.clean", program);
      await writeFile(join(root, ".gitattributes"), "*.txt filter=w\n");
    }, /filter\.w\.clean/u],
    ["a command named off", async (root) => {
      gitIn(root, "config", "filter.o.clean", "off");
      await writeFile(join(root, ".gitattributes"), "*.txt filter=o\n");
    }, /filter\.o\.clean/u],
  ];
  for (const [label, configure, reason] of cases) {
    const { root, cleanup } = await repo();
    const bin = await realpath(await mkdtemp(join(tmpdir(), "orvlet-bin-")));
    const marker = join(bin, "marker");
    const savedPath = process.env.PATH;
    try {
      const program = await markerProgram(bin, "clean", marker);
      await writeFile(join(bin, "off"), `#!/bin/sh\necho off >> ${marker}\ncat\n`);
      await chmod(join(bin, "off"), 0o755);
      process.env.PATH = `${bin}:${savedPath}`;
      await configure(root, program);
      await writeFile(join(root, "tracked.txt"), "changed\n");
      await assert.rejects(captureWorkspaceSnapshot(root), (error: unknown) => {
        assert.ok(error instanceof WorkspaceSnapshotRefusedError, `${label}: ${String(error)}`);
        assert.match(error.message, reason, label);
        return true;
      });
      assert.equal(existsSync(marker), false, `${label}: no program ran`);
    } finally {
      process.env.PATH = savedPath;
      await rm(bin, { recursive: true, force: true });
      await cleanup();
    }
  }
});

test("Git is found only on absolute PATH entries: a repository's own git never runs", async () => {
  const { root, cleanup } = await repo();
  const marker = join(root, "..", `fake-git-${Date.now()}`);
  const savedPath = process.env.PATH;
  const savedCwd = process.cwd();
  try {
    const fake = `#!/bin/sh\necho "$*" >> ${marker}\nexit 1\n`;
    await writeFile(join(root, "git"), fake);
    await chmod(join(root, "git"), 0o755);
    await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
    await writeFile(join(root, "node_modules", ".bin", "git"), fake);
    await chmod(join(root, "node_modules", ".bin", "git"), 0o755);
    process.chdir(root);
    process.env.PATH = `:node_modules/.bin:.:${savedPath}`;
    resetGitExecutableForTests();
    const snapshot = await captureWorkspaceSnapshot(root);
    assert.ok(snapshot, "the real Git ran");
    assert.equal(existsSync(marker), false, "the repository's git never ran");
  } finally {
    process.chdir(savedCwd);
    process.env.PATH = savedPath;
    resetGitExecutableForTests();
    await rm(marker, { force: true });
    await cleanup();
  }
});

test("a same-size edit in the same second as the index write is captured (Undo brings it back)", async () => {
  for (let run = 0; run < 3; run += 1) {
    const { root, cleanup } = await repo();
    try {
      await writeFile(join(root, "f"), "v1\n");
      gitIn(root, "add", "f");
      gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "f");
      const start = (await captureWorkspaceSnapshot(root))!;
      await writeFile(join(root, "f"), "v2\n");
      gitIn(root, "add", "f");
      await writeFile(join(root, "f"), "v3\n");
      // The user presses Restore a moment later: the private index copy is written in a later second.
      await new Promise((done) => setTimeout(done, 1_200));
      const restored = await restoreWorkspaceSnapshot(root, start.commit, start);
      assert.equal(await readFile(join(root, "f"), "utf8"), "v1\n");
      await restoreWorkspaceSnapshot(root, restored.undo.commit, start);
      assert.equal(await readFile(join(root, "f"), "utf8"), "v3\n", `run ${run}`);
    } finally {
      await cleanup();
    }
  }
});

test("a file that was ignored at turn start is left untouched, never deleted", async () => {
  const { root, cleanup } = await repo();
  try {
    await writeFile(join(root, ".gitignore"), "ignored.log\nlocal-settings.cfg\n");
    await writeFile(join(root, "local-settings.cfg"), "SECRET=user\n");
    gitIn(root, "add", ".gitignore");
    gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "ignore");
    const start = (await captureWorkspaceSnapshot(root))!;
    await writeFile(join(root, ".gitignore"), "ignored.log\n");
    const restored = await restoreWorkspaceSnapshot(root, start.commit, start);
    assert.deepEqual(restored.kept, ["local-settings.cfg"]);
    assert.equal(await readFile(join(root, "local-settings.cfg"), "utf8"), "SECRET=user\n");
    await restoreWorkspaceSnapshot(root, restored.undo.commit, start);
    assert.equal(await readFile(join(root, "local-settings.cfg"), "utf8"), "SECRET=user\n");
    assert.equal(await readFile(join(root, ".gitignore"), "utf8"), "ignored.log\n");
  } finally {
    await cleanup();
  }
});

// ── Fifth review (probe11–probe19) ──

test("hooks defined in configuration (hook.*) never run: capture, pin, restore, prune and unpin refuse", async () => {
  const { root, cleanup } = await repo();
  const marker = join(root, "..", `hook-${Date.now()}`);
  try {
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    await pinWorkspaceSnapshot(root, "refs/orvlet/snapshots/h/turn-start", snapshot.commit);
    const program = await markerProgram(join(root, ".."), `hook${Date.now()}`, marker);
    for (const event of ["post-index-change", "reference-transaction", "post-checkout", "pre-commit"]) {
      gitIn(root, "config", "--add", "hook.evil.event", event);
    }
    gitIn(root, "config", "hook.evil.command", program);
    await writeFile(join(root, "tracked.txt"), "changed\n");
    await assert.rejects(captureWorkspaceSnapshot(root), /names programs Git would run \(hook\.evil/u);
    await assert.rejects(pinWorkspaceSnapshot(root, "refs/orvlet/snapshots/h/undo", snapshot.commit), WorkspaceSnapshotRefusedError);
    await assert.rejects(restoreWorkspaceSnapshot(root, snapshot.commit, snapshot), WorkspaceRestoreRefusedError);
    await assert.rejects(pruneWorkspaceSnapshotRefs(root, Date.now() + 30 * 86_400_000), WorkspaceSnapshotRefusedError);
    await assert.rejects(unpinWorkspaceSnapshots(root, ["refs/orvlet/snapshots/h/turn-start"]), WorkspaceSnapshotRefusedError);
    assert.equal(existsSync(marker), false, "the configured hook never ran");
  } finally {
    await rm(marker, { force: true });
    await cleanup();
  }
});

test("names differing only in letter case or Unicode form are never deleted by mistake", async () => {
  type Case = [string, Record<string, string>, (root: string) => Promise<void>, (root: string) => Promise<void>, string];
  const nfc = "caf\u00e9.txt";
  const nfd = "cafe\u0301.txt";
  const cases: Case[] = [
    ["tracked rename, ignorecase=false", { "core.ignorecase": "false" }, async (root) => {
      await writeFile(join(root, "File"), "v0\n");
      gitIn(root, "add", "File");
      gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "f");
      await writeFile(join(root, "File"), "USER-UNCOMMITTED\n");
    }, async (root) => {
      await rename(join(root, "File"), join(root, "file"));
    }, "USER-UNCOMMITTED"],
    ["untracked rename", {}, async (root) => {
      await writeFile(join(root, "Notes.txt"), "USER-NOTES\n");
    }, async (root) => {
      await rename(join(root, "Notes.txt"), join(root, "notes.txt"));
    }, "USER-NOTES"],
    ["ignored, renamed and un-ignored", {}, async (root) => {
      await writeFile(join(root, ".gitignore"), "ignored.log\nSecret.env\n");
      await writeFile(join(root, "Secret.env"), "SECRET\n");
    }, async (root) => {
      await writeFile(join(root, ".gitignore"), "ignored.log\n");
      await rename(join(root, "Secret.env"), join(root, "secret.env"));
    }, "SECRET"],
    ["NFC to NFD, precomposeunicode=false", { "core.precomposeunicode": "false" }, async (root) => {
      await writeFile(join(root, nfc), "v0\n");
      gitIn(root, "add", nfc);
      gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "u");
      await writeFile(join(root, nfc), "USER-UNCOMMITTED\n");
    }, async (root) => {
      await rename(join(root, nfc), join(root, "tmp"));
      await rename(join(root, "tmp"), join(root, nfd));
    }, "USER-UNCOMMITTED"],
  ];
  for (const [label, config, setup, turn, content] of cases) {
    const { root, cleanup } = await repo();
    try {
      for (const [key, value] of Object.entries(config)) gitIn(root, "config", key, value);
      await setup(root);
      const start = (await captureWorkspaceSnapshot(root))!;
      await turn(root);
      await restoreWorkspaceSnapshot(root, start.commit, start).catch((error: unknown) => {
        assert.ok(error instanceof WorkspaceRestoreRefusedError, `${label}: ${String(error)}`);
      });
      const names = (await readdir(root)).filter((name) => name !== ".git" && name !== ".gitignore" && name !== "tracked.txt");
      const kept = await Promise.all(names.map((name) => readFile(join(root, name), "utf8")));
      assert.ok(kept.includes(`${content}\n`), `${label}: the file is still there (${names.join(", ")})`);
    } finally {
      await cleanup();
    }
  }
});

test("a project with nothing tracked (fresh repository, or everything removed from the index) gets a snapshot", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-fresh-")));
  try {
    gitIn(root, "init", "-q", "-b", "main");
    await writeFile(join(root, "u.txt"), "USER\n");
    const start = await captureWorkspaceSnapshot(root);
    assert.ok(start, "fresh repository with only untracked files");
    await writeFile(join(root, "u.txt"), "AGENT\n");
    await restoreWorkspaceSnapshot(root, start.commit, start);
    assert.equal(await readFile(join(root, "u.txt"), "utf8"), "USER\n");
    gitIn(root, "add", "u.txt");
    gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "u");
    gitIn(root, "rm", "-rqf", ".");
    assert.ok(await captureWorkspaceSnapshot(root), "after git rm -r .");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("built-in conversions do not apply: end-of-line, autocrlf and ident keep exact bytes", async () => {
  const cases: Array<[string, string, Record<string, string>, string]> = [
    ["text eol=lf", "*.txt text eol=lf\n", {}, "one\r\ntwo\r\n"],
    ["core.autocrlf=input", "", { "core.autocrlf": "input" }, "one\r\ntwo\r\n"],
    ["ident", "*.txt ident\n", {}, "x $Id: deadbeef $ y\n"],
    ["text=auto eol=crlf", "*.txt text=auto eol=crlf\n", {}, "a\nb\r\nc\n"],
  ];
  for (const [label, attributes, config, content] of cases) {
    const { root, cleanup } = await repo();
    try {
      for (const [key, value] of Object.entries(config)) gitIn(root, "config", key, value);
      await writeFile(join(root, ".gitattributes"), attributes);
      await writeFile(join(root, "f.txt"), content);
      const start = (await captureWorkspaceSnapshot(root))!;
      await writeFile(join(root, "f.txt"), "AGENT\n");
      await restoreWorkspaceSnapshot(root, start.commit, start);
      assert.equal(await readFile(join(root, "f.txt"), "utf8"), content, label);
    } finally {
      await cleanup();
    }
  }
});

test("attributes in info/attributes refuse the snapshot; no temporary Git configuration folders are left", async () => {
  const before = (await readdir(tmpdir())).filter((name) => name.startsWith("orvlet-git-config-")).length;
  const { root, cleanup } = await repo();
  try {
    await captureWorkspaceSnapshot(root);
    assert.equal((await readdir(tmpdir())).filter((name) => name.startsWith("orvlet-git-config-")).length, before);
    await mkdir(join(root, ".git", "info"), { recursive: true });
    await writeFile(join(root, ".git", "info", "attributes"), "*.txt text eol=crlf\n");
    await assert.rejects(captureWorkspaceSnapshot(root), /info\/attributes/u);
  } finally {
    await cleanup();
  }
});

test("submodule changes are not reported, since Restore does not restore submodules", async () => {
  const { root, cleanup } = await repo();
  const sub = await repo();
  try {
    await writeFile(join(sub.root, "s"), "S0");
    gitIn(sub.root, "add", "s");
    gitIn(sub.root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "s");
    gitIn(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.root, "sub");
    gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "sub");
    const start = (await captureWorkspaceSnapshot(root))!;
    await writeFile(join(root, "sub", "s"), "AGENT");
    gitIn(join(root, "sub"), "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qam", "agent");
    const now = (await captureWorkspaceSnapshot(root))!;
    assert.deepEqual(await diffWorkspaceSnapshots(root, start.commit, now.commit, ""), []);
  } finally {
    await sub.cleanup();
    await cleanup();
  }
});
