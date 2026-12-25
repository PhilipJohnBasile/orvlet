import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { GitConflictPreviewTargets } from "@orvlet/shared";
import { createGitConflictPreviewService } from "../src/git/conflictPreviewService.js";
import { parseGitConflictPreview } from "../src/git/conflictPreviewParser.js";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";
import {
  createGitCommandProvider,
  type GitCommandProvider,
} from "../src/git/providers/gitCommandProvider.js";

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  return (
    await exec("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    })
  ).stdout.trim();
}
function commands(): GitCommandProvider {
  const actual = createGitCommandProvider();
  return {
    resolveGitBinary: () => actual.resolveGitBinary(),
    run: (options) =>
      actual.run({
        ...options,
        env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...options.env },
      }),
  };
}
function make(provider = commands()) {
  return createGitConflictPreviewService({
    repo: createGitCliRepo({ commandProvider: provider }),
    commandProvider: provider,
  });
}
function request(data: GitConflictPreviewTargets, cwd: string, ref = "refs/heads/target") {
  const target = data.targets.find((entry) => entry.ref === ref)!;
  assert.ok(target);
  const { targets: _targets, truncated: _truncated, ...identity } = data;
  return { ...identity, workspacePath: cwd, targetRef: ref, targetCommitId: target.commitId };
}
async function fixture(run: (cwd: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-conflict-preview-test-")));
  const cwd = join(root, ("repo-" + String.fromCodePoint(0x96ea) + "\nwith space "));
  try {
    await mkdir(cwd);
    await git(cwd, "init", "-q", "-b", "main");
    await git(cwd, "config", "user.name", "Preview Fixture");
    await git(cwd, "config", "user.email", "fixture@example.invalid");
    await writeFile(join(cwd, "same.txt"), "one\ntwo\nthree\n");
    await git(cwd, "add", ".");
    await git(cwd, "commit", "-qm", "base");
    await git(cwd, "branch", "target");
    await run(cwd);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
async function commit(cwd: string, branch: string, path: string, content: string | Buffer) {
  await git(cwd, "switch", "-q", branch);
  await writeFile(join(cwd, path), content);
  await git(cwd, "add", ".");
  await git(cwd, "commit", "-qm", `${branch} change`);
}
async function inventory(root: string): Promise<string> {
  const hash = createHash("sha256");
  async function visit(path: string) {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const absolute = join(path, entry.name);
      hash.update(absolute.slice(root.length));
      if (entry.isDirectory()) await visit(absolute);
      else hash.update(await readFile(absolute));
    }
  }
  await visit(root);
  return hash.digest("hex");
}

test("real three-way conflicts use isolated objects and preserve every original repository/worktree byte", async () =>
  fixture(async (cwd) => {
    await commit(cwd, "target", "same.txt", "target\ntwo\nthree\n");
    await commit(cwd, "main", "same.txt", "main\ntwo\nthree\n");
    await git(cwd, "update-ref", "refs/remotes/origin/target", "target");
    await git(cwd, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/target");
    await writeFile(join(cwd, "staged.txt"), "staged\n");
    await git(cwd, "add", "staged.txt");
    await writeFile(join(cwd, "same.txt"), "dirty\n");
    await writeFile(join(cwd, "untracked.txt"), "private\n");
    const base = commands();
    const temporary: string[] = [];
    const service = make({
      ...base,
      async run(options) {
        assert.ok(
          !options.args.some((arg) =>
            ["fetch", "checkout", "switch", "reset", "update-ref"].includes(arg),
          ),
        );
        const result = await base.run(options);
        if (options.args.includes("merge-tree")) {
          const directory = options.env?.GIT_DIR;
          assert.ok(directory);
          temporary.push(directory);
          assert.ok(directory.startsWith(tmpdir()));
          assert.equal(options.env?.GIT_OBJECT_DIRECTORY, join(directory, "objects"));
          assert.equal(options.env?.GIT_QUARANTINE_PATH, join(directory, "objects"));
          assert.ok(
            (await readdir(join(directory, "objects"))).some((entry) =>
              /^[a-f0-9]{2}$/u.test(entry),
            ),
          );
        }
        return result;
      },
    });
    const list = await service.getConflictPreviewTargets({ workspacePath: cwd });
    assert.ok(list.targets.some((entry) => entry.ref === "refs/remotes/origin/target"));
    assert.ok(!list.targets.some((entry) => entry.ref === "refs/remotes/origin/HEAD"));
    const before = await inventory(cwd);
    const result = await service.previewBranchConflicts(
      request(list, cwd, "refs/remotes/origin/target"),
    );
    assert.equal(result.status, "conflicts");
    assert.deepEqual(result.conflicts, ["same.txt"]);
    assert.ok(result.messages.some((entry) => entry.kind.includes("CONFLICT")));
    assert.equal(result.headCommitId, list.headCommitId);
    assert.equal(await inventory(cwd), before);
    for (const path of temporary) await assert.rejects(access(path), { code: "ENOENT" });
  }));

test("disjoint edits and identical overlapping edits are clean; committed union attributes are respected", async () => {
  for (const mode of ["disjoint", "same", "union"])
    await fixture(async (cwd) => {
      if (mode === "union") {
        await writeFile(join(cwd, ".gitattributes"), "same.txt merge=union\n");
        await git(cwd, "add", ".");
        await git(cwd, "commit", "-qm", "union policy");
        await git(cwd, "branch", "-f", "target", "HEAD");
      }
      await commit(cwd, "target", "same.txt", "target\ntwo\nthree\n");
      await commit(
        cwd,
        "main",
        "same.txt",
        mode === "same"
          ? "target\ntwo\nthree\n"
          : mode === "union"
            ? "main\ntwo\nthree\n"
            : "one\ntwo\nmain\n",
      );
      const service = make();
      const list = await service.getConflictPreviewTargets({ workspacePath: cwd });
      const before = await inventory(cwd);
      const result = await service.previewBranchConflicts(request(list, cwd));
      assert.equal(result.status, "clean", `${mode}: ${JSON.stringify(result)}`);
      assert.deepEqual(result.conflicts, []);
      assert.equal(await inventory(cwd), before);
    });
});

test("binary, rename/rename and directory/file conflicts are actual Git conflict records", async () => {
  for (const mode of ["binary", "rename", "directory"])
    await fixture(async (cwd) => {
      if (mode === "binary") {
        await commit(cwd, "target", "same.txt", Buffer.from([0, 1, 2]));
        await commit(cwd, "main", "same.txt", Buffer.from([0, 4, 5]));
      } else if (mode === "rename") {
        for (const branch of ["target", "main"]) {
          await git(cwd, "switch", "-q", branch);
          await git(cwd, "mv", "same.txt", `${branch}.txt`);
          await git(cwd, "commit", "-qm", branch);
        }
      } else {
        await commit(cwd, "target", "collision", "file\n");
        await git(cwd, "switch", "-q", "main");
        await mkdir(join(cwd, "collision"));
        await writeFile(join(cwd, "collision", "inside.txt"), "directory\n");
        await git(cwd, "add", ".");
        await git(cwd, "commit", "-qm", "directory");
      }
      const service = make();
      const list = await service.getConflictPreviewTargets({ workspacePath: cwd });
      const before = await inventory(cwd);
      const result = await service.previewBranchConflicts(request(list, cwd));
      assert.equal(result.status, "conflicts", mode);
      assert.ok(result.messages.some((entry) => entry.kind.includes("CONFLICT")));
      assert.equal(await inventory(cwd), before);
    });
});

test("changed refs and merge policy invalidate results; custom drivers, renormalization and external attributes never run", async () =>
  fixture(async (cwd) => {
    await commit(cwd, "target", "same.txt", "target\n");
    await commit(cwd, "main", "same.txt", "main\n");
    const service = make();
    const list = await service.getConflictPreviewTargets({ workspacePath: cwd });
    await git(cwd, "branch", "-f", "target", "main");
    assert.equal((await service.previewBranchConflicts(request(list, cwd))).status, "stale");
    const fresh = await service.getConflictPreviewTargets({ workspacePath: cwd });
    const marker = join(cwd, "must-not-exist");
    await git(cwd, "config", "merge.custom.driver", `touch '${marker}'`);
    assert.equal((await service.previewBranchConflicts(request(fresh, cwd))).status, "unsupported");
    await assert.rejects(access(marker), { code: "ENOENT" });
    await git(cwd, "config", "--unset", "merge.custom.driver");
    await git(cwd, "config", "merge.renormalize", "true");
    assert.equal((await service.previewBranchConflicts(request(fresh, cwd))).status, "unsupported");
    await git(cwd, "config", "--unset", "merge.renormalize");
    await writeFile(join(cwd, ".git/info/attributes"), "* merge=union\n");
    assert.equal((await service.previewBranchConflicts(request(fresh, cwd))).status, "unsupported");
    await rm(join(cwd, ".git/info/attributes"));
    const base = commands();
    const changing = make({
      ...base,
      async run(options) {
        const result = await base.run(options);
        if (options.args.includes("merge-tree")) await git(cwd, "config", "merge.renames", "false");
        return result;
      },
    });
    assert.equal((await changing.previewBranchConflicts(request(fresh, cwd))).status, "stale");
  }));

test("unknown committed drivers and unrelated histories are refused; timeouts/truncation never become clean and dispose storage", async () =>
  fixture(async (cwd) => {
    await writeFile(join(cwd, ".gitattributes"), "* merge=unavailable\n");
    await git(cwd, "add", ".");
    await git(cwd, "commit", "-qm", "unknown driver");
    const service = make();
    const initial = await service.getConflictPreviewTargets({ workspacePath: cwd });
    assert.equal(
      (await service.previewBranchConflicts(request(initial, cwd))).status,
      "unsupported",
    );
    await git(cwd, "rm", ".gitattributes");
    await git(cwd, "commit", "-qm", "remove driver");
    for (const mode of ["timeout", "truncation", "malformed"]) {
      const base = commands();
      let temporary = "";
      const faulty = make({
        ...base,
        async run(options) {
          const result = await base.run(options);
          if (!options.args.includes("merge-tree")) return result;
          assert.ok(options.env?.GIT_DIR);
          temporary = options.env.GIT_DIR;
          return {
            ...result,
            timedOut: mode === "timeout",
            outputTruncated: mode === "truncation",
            stdout: mode === "malformed" ? "incomplete" : result.stdout,
          };
        },
      });
      const list = await faulty.getConflictPreviewTargets({ workspacePath: cwd });
      await assert.rejects(
        faulty.previewBranchConflicts(request(list, cwd)),
        /timed out|exceeded|incomplete/u,
      );
      await assert.rejects(access(temporary), { code: "ENOENT" });
    }
    await git(cwd, "switch", "--orphan", "unrelated");
    await writeFile(join(cwd, "new.txt"), "new\n");
    await git(cwd, "add", ".");
    await git(cwd, "commit", "-qm", "unrelated");
    await git(cwd, "switch", "main");
    const list = await service.getConflictPreviewTargets({ workspacePath: cwd });
    await assert.rejects(
      service.previewBranchConflicts(request(list, cwd, "refs/heads/unrelated")),
      /related history|unrelated/u,
    );
  }));

test("machine parser refuses malformed tails, counts, inconsistent clean results and missing separators", () => {
  const oid = "a".repeat(40);
  for (const output of [
    oid,
    `${oid}\0path\0`,
    `${oid}\0\0x\0`,
    [oid, "", "2", "path", "kind", ""].join("\0"),
    `${oid}\0path\0\0`,
  ])
    assert.throws(() => parseGitConflictPreview(output, 0));
});

test("a missing local merge blob cannot trigger a fetch or a clean result", async () =>
  fixture(async (cwd) => {
    await commit(cwd, "target", "same.txt", "target\n");
    await commit(cwd, "main", "same.txt", "main\n");
    const blob = await git(cwd, "rev-parse", "target:same.txt");
    await rm(join(cwd, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const base = commands();
    let merged = false;
    const service = make({
      ...base,
      async run(options) {
        assert.ok(!options.args.includes("fetch"));
        if (options.args.includes("merge-tree")) {
          merged = true;
          // The provider's hardening sets GIT_NO_LAZY_FETCH and protocol.allow=never for every
          // internal call (specs/git-hardening.md); the preview's storage is Orvlet's own.
          assert.equal(options.trust, "internal-write");
        }
        return await base.run(options);
      },
    });
    const list = await service.getConflictPreviewTargets({ workspacePath: cwd });
    const before = await inventory(cwd);
    await assert.rejects(
      service.previewBranchConflicts(request(list, cwd)),
      /complete local objects/u,
    );
    assert.equal(merged, true);
    assert.equal(await inventory(cwd), before);
  }));

test("HEAD movement during computation is stale, and submodule or shallow histories are unsupported", async () =>
  fixture(async (cwd) => {
    await commit(cwd, "target", "same.txt", "target\n");
    await commit(cwd, "main", "same.txt", "main\n");
    const base = commands();
    const service = make({
      ...base,
      async run(options) {
        const result = await base.run(options);
        if (options.args.includes("merge-tree"))
          await git(cwd, "commit", "--allow-empty", "-qm", "External movement");
        return result;
      },
    });
    const snapshot = await service.getConflictPreviewTargets({ workspacePath: cwd });
    assert.equal((await service.previewBranchConflicts(request(snapshot, cwd))).status, "stale");
    const plain = make();
    const oid = await git(cwd, "rev-parse", "HEAD");
    await git(cwd, "update-index", "--add", "--cacheinfo", `160000,${oid},nested-repository`);
    await git(cwd, "commit", "-qm", "Gitlink");
    let list = await plain.getConflictPreviewTargets({ workspacePath: cwd });
    assert.equal((await plain.previewBranchConflicts(request(list, cwd))).status, "unsupported");
    await git(cwd, "rm", "--cached", "nested-repository");
    await git(cwd, "commit", "-qm", "Remove gitlink");
    await writeFile(join(cwd, ".git", "shallow"), `${await git(cwd, "rev-parse", "HEAD")}\n`);
    list = await plain.getConflictPreviewTargets({ workspacePath: cwd });
    assert.equal((await plain.previewBranchConflicts(request(list, cwd))).status, "unsupported");
  }));
