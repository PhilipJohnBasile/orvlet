import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { verifyWorktreeParkingCapture } from "../src/git/worktreeParking.js";
const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", args, { cwd })).stdout;
}
async function fixture(
  run: (ctx: {
    repo: string;
    root: string;
    worktree: string;
    service: ReturnType<typeof createGitWorktreeService>;
  }) => Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-parking-")));
  const repo = join(root, "repo");
  try {
    await mkdir(repo);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "file.txt"), "base\n");
    await writeFile(join(repo, ".gitignore"), "ignored\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "base");
    const service = createGitWorktreeService({ parkingActivity: async () => ({ busy: false }), managedRoot: () => join(root, "managed") });
    const created = await service.create({
      workspacePath: repo,
      title: "Unfinished",
      taskId: "unfinished",
    });
    await run({ repo, root, worktree: created.worktreePath, service });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const provider = createGitCommandProvider();
const runGit = (cwd: string, args: string[]) => provider.run({ cwd, args, trust: "user-action" });

test("durable capture preserves mixed index/content and pins history across restart and branch changes", async () => {
  await fixture(async ({ repo, root, worktree, service }) => {
    await writeFile(join(worktree, "file.txt"), "staged\n");
    await git(worktree, "add", "file.txt");
    await writeFile(join(worktree, "file.txt"), "unstaged\n");
    await writeFile(join(worktree, "binary"), Buffer.from([0, 1, 255, 9]));
    await chmod(join(worktree, "binary"), 0o755);
    await git(worktree, "add", "binary");
    await writeFile(join(worktree, "binary"), Buffer.from([0, 5, 254]));
    await mkdir(join(worktree, "nested"));
    await writeFile(join(worktree, "nested", "untracked"), "untracked\n");
    const before = await git(worktree, "status", "--porcelain=v1", "-z");
    const stashBefore = await git(worktree, "stash", "list");
    const stagedBefore = await git(worktree, "diff", "--cached", "--binary");
    const result = await service.prepareParking({
      workspacePath: repo,
      worktreePath: worktree,
      worktreeIdentity: " remote-checkout:unfinished ",
      confirm: true,
    });
    assert.equal(result.reclaimAllowed, false);
    assert.equal(result.manifest.workspaceIdentity, "remote-checkout:unfinished");
    assert.equal(await git(worktree, "status", "--porcelain=v1", "-z"), before);
    assert.equal(await git(worktree, "stash", "list"), stashBefore);
    assert.equal(await git(worktree, "diff", "--cached", "--binary"), stagedBefore);
    const manifest = await verifyWorktreeParkingCapture({
      run: runGit,
      directory: dirname(result.manifestPath),
      repoRoot: repo,
    });
    assert.deepEqual(manifest, result.manifest);
    const restored = join(root, "restored");
    await git(repo, "worktree", "add", "--detach", restored, manifest.head);
    await git(restored, "stash", "apply", "--index", manifest.recoveryCommit);
    assert.equal(await git(restored, "diff", "--cached", "--binary"), stagedBefore);
    assert.equal(await readFile(join(restored, "file.txt"), "utf8"), "unstaged\n");
    assert.deepEqual(await readFile(join(restored, "binary")), Buffer.from([0, 5, 254]));
    for (const [index, file] of manifest.files.entries()) {
      assert.equal(
        await readFile(join(dirname(result.manifestPath), "files", String(index)), "utf8"),
        "untracked\n",
      );
      assert.equal(file.path, "nested/untracked");
    }
    await git(worktree, "add", ".");
    await git(worktree, "commit", "-qm", "later");
    assert.equal(
      (
        await verifyWorktreeParkingCapture({
          run: runGit,
          directory: dirname(result.manifestPath),
          repoRoot: repo,
        })
      ).head,
      manifest.head,
    );
    await writeFile(join(dirname(result.manifestPath), "files", "0"), "corrupt");
    await assert.rejects(
      verifyWorktreeParkingCapture({
        run: runGit,
        directory: dirname(result.manifestPath),
        repoRoot: repo,
      }),
      /verification/u,
    );
  });
});

test("ignored, symlink, oversize and active operation refuse capture without changing original", async () => {
  await fixture(async ({ repo, worktree, service }) => {
    const request = { workspacePath: repo, worktreePath: worktree, confirm: true as const };
    await writeFile(join(worktree, "ignored"), "retained secret");
    await assert.rejects(service.prepareParking(request), /Ignored/u);
    assert.equal(await readFile(join(worktree, "ignored"), "utf8"), "retained secret");
    await rm(join(worktree, "ignored"));
    await symlink("file.txt", join(worktree, "link"));
    await assert.rejects(service.prepareParking(request), /symbolic links/u);
    await rm(join(worktree, "link"));
    await writeFile(join(worktree, "large"), Buffer.alloc(5 * 1024 * 1024 + 1));
    await assert.rejects(service.prepareParking(request), /5 MiB/u);
    await rm(join(worktree, "large"));
    const mergeHead = (await git(worktree, "rev-parse", "--git-path", "MERGE_HEAD")).trim();
    await writeFile(mergeHead, `${(await git(worktree, "rev-parse", "HEAD")).trim()}\n`);
    await assert.rejects(service.prepareParking(request), /current Git operation/u);
    assert.equal(await readFile(join(worktree, "file.txt"), "utf8"), "base\n");
  });
});

test("requires confirmation, registered metadata and unlocked non-main identity", async () => {
  await fixture(async ({ repo, worktree, service }) => {
    await assert.rejects(
      service.prepareParking({
        workspacePath: repo,
        worktreePath: worktree,
        confirm: false,
      } as never),
    );
    await assert.rejects(
      service.prepareParking({ workspacePath: repo, worktreePath: repo, confirm: true }),
      /non-main/u,
    );
    await git(repo, "worktree", "lock", worktree);
    await assert.rejects(
      service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true }),
      /unlocked/u,
    );
    await git(repo, "worktree", "unlock", worktree);
    await git(worktree, "switch", "-c", "different");
    await assert.rejects(
      service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true }),
      /branch/u,
    );
  });
});

test("source mutation during capture refuses completion; pinned incomplete capture never permits reclaim", async () => {
  await fixture(async ({ repo, root, worktree }) => {
    await writeFile(join(worktree, "file.txt"), "before\n");
    let mutated = false;
    const service = createGitWorktreeService({ parkingActivity: async () => ({ busy: false }),
      managedRoot: () => join(root, "managed"),
      gitCommandProvider: {
        resolveGitBinary: () => provider.resolveGitBinary(),
        async run(options) {
          const result = await provider.run(options);
          if (options.args.includes("stash") && options.args.includes("create") && !mutated) {
            mutated = true;
            await writeFile(join(worktree, "new-file"), "arrived during capture");
          }
          return result;
        },
      },
    });
    await assert.rejects(
      service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true }),
      /changed/u,
    );
    assert.equal(await readFile(join(worktree, "new-file"), "utf8"), "arrived during capture");
    assert.equal(await readFile(join(worktree, "file.txt"), "utf8"), "before\n");
    assert.equal(await git(worktree, "stash", "list"), "");
  });
});

test("truncated or failed Git capture cannot publish a recovery manifest", async () => {
  await fixture(async ({ repo, root, worktree }) => {
    for (const failure of ["truncated", "failed"]) {
      const service = createGitWorktreeService({ parkingActivity: async () => ({ busy: false }),
        managedRoot: () => join(root, "managed"),
        gitCommandProvider: {
          resolveGitBinary: () => provider.resolveGitBinary(),
          async run(options) {
            const result = await provider.run(options);
            return options.args.includes("write-tree")
              ? {
                  ...result,
                  outputTruncated: failure === "truncated",
                  exitCode: failure === "failed" ? 1 : result.exitCode,
                }
              : result;
          },
        },
      });
      await assert.rejects(
        service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true }),
        /Git operation/u,
      );
      assert.equal(await readFile(join(worktree, "file.txt"), "utf8"), "base\n");
    }
  });
});

test("clean capture verifies after restart and refuses a missing recovery ref", async () => {
  await fixture(async ({ repo, worktree, service }) => {
    const capture = await service.prepareParking({
      workspacePath: repo,
      worktreePath: worktree,
      confirm: true,
    });
    assert.equal(capture.manifest.workspaceIdentity, worktree);
    assert.equal(capture.manifest.stashCommit, null);
    assert.equal(capture.reclaimAllowed, false);
    await verifyWorktreeParkingCapture({
      run: runGit,
      directory: dirname(capture.manifestPath),
      repoRoot: repo,
    });
    await git(repo, "update-ref", "-d", capture.manifest.ref);
    await assert.rejects(
      verifyWorktreeParkingCapture({
        run: runGit,
        directory: dirname(capture.manifestPath),
        repoRoot: repo,
      }),
      /Git operation/u,
    );
  });
});

test("hidden tracked modifications and failed operation probes refuse capture", async () => {
  await fixture(async ({ repo, root, worktree, service }) => {
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      await git(worktree, "update-index", `--${flag}`, "file.txt");
      await writeFile(join(worktree, "file.txt"), "hidden data\n");
      await assert.rejects(
        service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true }),
        /assume-unchanged/u,
      );
      assert.equal(await readFile(join(worktree, "file.txt"), "utf8"), "hidden data\n");
      await git(worktree, "update-index", `--no-${flag}`, "file.txt");
    }
    const failedProbe = createGitWorktreeService({ parkingActivity: async () => ({ busy: false }),
      managedRoot: () => join(root, "managed"),
      gitCommandProvider: {
        resolveGitBinary: () => provider.resolveGitBinary(),
        async run(options) {
          const result = await provider.run(options);
          return options.args.includes("MERGE_HEAD")
            ? { ...result, exitCode: 1, stdout: "" }
            : result;
        },
      },
    });
    await assert.rejects(
      failedProbe.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true }),
      /Git operation/u,
    );
  });
});

test("missing captured Git blob refuses recovery verification", async () => {
  await fixture(async ({ repo, worktree, service }) => {
    await writeFile(join(worktree, "file.txt"), "unique captured bytes\n");
    const capture = await service.prepareParking({
      workspacePath: repo,
      worktreePath: worktree,
      confirm: true,
    });
    const blob = (
      await git(repo, "rev-parse", `${capture.manifest.recoveryCommit}:file.txt`)
    ).trim();
    const objects = (
      await git(repo, "rev-parse", "--path-format=absolute", "--git-path", "objects")
    ).trim();
    await rm(join(objects, blob.slice(0, 2), blob.slice(2)));
    await assert.rejects(
      verifyWorktreeParkingCapture({
        run: runGit,
        directory: dirname(capture.manifestPath),
        repoRoot: repo,
      }),
      /Git operation/u,
    );
    assert.equal(await readFile(join(worktree, "file.txt"), "utf8"), "unique captured bytes\n");
  });
});

test("recovery restores mixed data through existing owner, verifies before setup and repeats without reapplying", async () => {
  await fixture(async ({ repo, root, worktree, service }) => {
    await writeFile(join(worktree, "file.txt"), "staged recovery\n"); await git(worktree, "add", "file.txt");
    await writeFile(join(worktree, "file.txt"), "working recovery\n");
    await writeFile(join(worktree, "untracked.txt"), "retained new file\n");
    const staged = await git(worktree, "diff", "--cached", "--binary");
    const before = await git(worktree, "status", "--porcelain=v1", "-z");
    const capture = await service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true });
    let setup = 0;
    const recoveryService = createGitWorktreeService({ parkingActivity: async () => ({ busy: false }), managedRoot: () => join(root, "managed"), preferences: async () => ({ fetchBeforeCreate: true }), environmentHooks: {
      async runWorktreeSetup({ worktreePath }) {
        setup++;
        assert.equal(await readFile(join(worktreePath, "file.txt"), "utf8"), "working recovery\n");
        assert.equal(await readFile(join(worktreePath, "untracked.txt"), "utf8"), "retained new file\n");
        assert.equal(await git(worktreePath, "diff", "--cached", "--binary"), staged);
        return { status: "not-configured" };
      },
      async runWorktreeCleanup() { throw new Error("Recovery must not invoke cleanup"); },
      async waitForRun() { return null; },
    } });
    const request = { workspacePath: repo, recoveryId: capture.manifest.recoveryId, confirm: true as const };
    const recovered = await recoveryService.recoverParking(request);
    assert.equal(recovered.reclaimAllowed, false); assert.equal(recovered.alreadyRecovered, false);
    assert.notEqual(recovered.checkout.worktreePath, worktree);
    assert.equal(await git(recovered.checkout.worktreePath, "diff", "--cached", "--binary"), staged);
    assert.equal(await git(worktree, "status", "--porcelain=v1", "-z"), before);
    assert.equal(setup, 1);
    const again = await recoveryService.recoverParking(request);
    assert.equal(again.alreadyRecovered, true); assert.equal(again.checkout.worktreePath, recovered.checkout.worktreePath); assert.equal(setup, 1);
    const listed = await recoveryService.listParking({ workspacePath: repo });
    assert.equal(listed.captures[0]?.state, "recovered"); assert.equal(listed.captures[0]?.reclaimAllowed, false);
    await writeFile(join(recovered.checkout.worktreePath, "file.txt"), "user edited recovered checkout\n");
    await assert.rejects(recoveryService.recoverParking(request), /incomplete or changed/u);
    assert.equal(await readFile(join(recovered.checkout.worktreePath, "file.txt"), "utf8"), "user edited recovered checkout\n");
  });
});

test("Host busy/unavailable admission refuses capture/recovery and releases its admission after failure", async () => {
  await fixture(async ({ repo, root, worktree, service }) => {
    const capture = await service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true });
    let busy = true;
    const guarded = createGitWorktreeService({ managedRoot: () => join(root, "managed"), parkingActivity: async () => ({ busy, reason: "Owning Host task is running" }) });
    await assert.rejects(guarded.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true }), /running/u);
    await assert.rejects(guarded.recoverParking({ workspacePath: repo, recoveryId: capture.manifest.recoveryId, confirm: true }), /running/u);
    busy = false;
    assert.equal((await guarded.recoverParking({ workspacePath: repo, recoveryId: capture.manifest.recoveryId, confirm: true })).reclaimAllowed, false);
    const unavailable = createGitWorktreeService({ managedRoot: () => join(root, "managed") });
    await assert.rejects(unavailable.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true }), /cannot establish/u);
    assert.equal(await readFile(join(worktree, "file.txt"), "utf8"), "base\n");
  });
});

test("capture rejects activity starting before completion and overlapping commands without a duplicate queue", async () => {
  await fixture(async ({ repo, root, worktree }) => {
    let calls = 0;
    const changed = createGitWorktreeService({ managedRoot: () => join(root, "managed"), parkingActivity: async () => ({ busy: ++calls > 1 }) });
    await assert.rejects(changed.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true }), /busy/u);
    let release: (() => void) | undefined;
    let entered: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const seen = new Promise<void>((resolve) => { entered = resolve; });
    const concurrent = createGitWorktreeService({ managedRoot: () => join(root, "managed"), parkingActivity: async () => { entered?.(); await blocked; return { busy: false }; } });
    const first = concurrent.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true });
    await seen;
    await assert.rejects(concurrent.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true }), /already in progress/u);
    release?.(); await first;
  });
});

test("interrupted partial recovery retains paths, refuses reapplication and resumes fully restored verification only", async () => {
  await fixture(async ({ repo, root, worktree, service }) => {
    await writeFile(join(worktree, "file.txt"), "captured interrupted change\n");
    const capture = await service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true });
    let failed = false;
    let setup = 0;
    const interrupted = createGitWorktreeService({ parkingActivity: async () => ({ busy: false }), managedRoot: () => join(root, "managed"), gitCommandProvider: {
      resolveGitBinary: () => provider.resolveGitBinary(),
      async run(options) {
        if (options.args.includes("stash") && options.args.includes("apply") && !failed) {
          failed = true;
          const result = await provider.run({ ...options, args: ["rev-parse", "HEAD"] });
          return { ...result, exitCode: 1 };
        }
        return await provider.run(options);
      },
    }, environmentHooks: {
      async runWorktreeSetup() { setup++; return { status: "not-configured" }; }, async runWorktreeCleanup() { throw new Error("No cleanup"); }, async waitForRun() { return null; },
    } });
    const request = { workspacePath: repo, recoveryId: capture.manifest.recoveryId, confirm: true as const };
    await assert.rejects(interrupted.recoverParking(request), /partial recovery/u);
    const list = await interrupted.listParking({ workspacePath: repo });
    const partial = list.captures[0]?.recoveredWorktreePath; assert.ok(partial);
    assert.equal(list.captures[0]?.state, "incomplete"); assert.equal(setup, 0);
    const held = await interrupted.getReadiness({ workspacePath: partial }); assert.ok(held);
    assert.notEqual(held.phase, "ready");
    await assert.rejects(interrupted.retrySetup({ workspacePath: partial, expectedGeneration: held.generation }), /not completed verification/u);
    await assert.rejects(interrupted.repairCheckout({ workspacePath: partial, expectedGeneration: held.generation, confirmCommittedFilesOnly: true }), /not completed verification/u);
    assert.equal(setup, 0);
    await assert.rejects(interrupted.recoverParking(request), /not reapplied/u);
    assert.equal(await readFile(join(partial, "file.txt"), "utf8"), "base\n");
    // Simulate the bytes of a fully completed restore whose completion record was interrupted.
    await git(partial, "stash", "apply", "--index", capture.manifest.recoveryCommit);
    const resumed = await interrupted.recoverParking(request);
    assert.equal(resumed.checkout.worktreePath, partial); assert.equal(setup, 1);
    assert.equal(await readFile(join(worktree, "file.txt"), "utf8"), "captured interrupted change\n");
  });
});

test("workspace identity mismatch refuses capture and recovery without merging equal paths", async () => {
  await fixture(async ({ repo, worktree, service }) => {
    await assert.rejects(service.prepareParking({ workspacePath: repo, workspaceIdentity: "different:identity", worktreePath: worktree, confirm: true }), /different parent/u);
    const capture = await service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true });
    await assert.rejects(service.recoverParking({ workspacePath: repo, workspaceIdentity: "different:identity", recoveryId: capture.manifest.recoveryId, confirm: true }), /different workspace/u);
    assert.equal((await service.listParking({ workspacePath: repo, workspaceIdentity: "different:identity" })).captures.length, 0);
  });
});

test("Git-normalized raw bytes refuse false recovery success and retain the source", async () => {
  await fixture(async ({ repo, worktree, service }) => {
    await git(worktree, "config", "core.autocrlf", "true");
    await writeFile(join(worktree, "file.txt"), "raw mixed\r\nsecond\n");
    const capture = await service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true });
    // The new target uses the shared repository configuration and cannot reproduce mixed EOL bytes.
    await assert.rejects(service.recoverParking({ workspacePath: repo, recoveryId: capture.manifest.recoveryId, confirm: true }), /could not complete/u);
    assert.equal(await readFile(join(worktree, "file.txt"), "utf8"), "raw mixed\r\nsecond\n");
    assert.equal((await service.listParking({ workspacePath: repo })).captures[0]?.state, "incomplete");
  });
});

test("allocation crash after readiness journal keeps exact target across root setting changes and never duplicates", async () => {
  await fixture(async ({ repo, root, worktree, service }) => {
    await writeFile(join(worktree, "file.txt"), "allocation WIP\n");
    const capture = await service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true });
    let chosenRoot = join(root, "chosen-first");
    let crashed = false;
    const allocating = createGitWorktreeService({ parkingActivity: async () => ({ busy: false }), managedRoot: () => join(root, "managed"), preferences: async () => ({ rootDirectory: chosenRoot }), gitCommandProvider: {
      resolveGitBinary: () => provider.resolveGitBinary(),
      async run(options) {
        const result = await provider.run(options);
        if (options.args.includes("worktree") && options.args.includes("add") && !crashed) { crashed = true; throw new Error("Crash after worktree add, before allocation completion"); }
        return result;
      },
    } });
    const request = { workspacePath: repo, recoveryId: capture.manifest.recoveryId, confirm: true as const };
    await assert.rejects(allocating.recoverParking(request), /allocation could not complete/u);
    const before = await git(repo, "worktree", "list", "--porcelain");
    const saved = (await allocating.listParking({ workspacePath: repo })).captures[0];
    assert.ok(saved?.recoveredWorktreePath?.includes("chosen-first")); assert.equal(saved?.state, "incomplete");
    chosenRoot = join(root, "chosen-second");
    const metadata = JSON.parse(await readFile(join(root, "managed", (await allocating.list({ workspacePath: repo })).managedRoot.split("/").at(-1)!, ".meta", `recovery-${capture.manifest.recoveryId}.json`), "utf8"));
    assert.equal(metadata.readiness.recoveryId, capture.manifest.recoveryId);
    assert.notEqual(metadata.readiness.phase, "ready");
    await assert.rejects(allocating.recoverParking(request), /incomplete or changed/u);
    assert.equal(await git(repo, "worktree", "list", "--porcelain"), before);
    assert.equal(await readFile(join(worktree, "file.txt"), "utf8"), "allocation WIP\n");
  });
});

test("historical capture missing raw fingerprints is refused before checkout allocation", async () => {
  await fixture(async ({ repo, worktree, service }) => {
    const capture = await service.prepareParking({ workspacePath: repo, worktreePath: worktree, confirm: true });
    const legacy = { ...capture.manifest };
    delete legacy.workingFiles; delete legacy.missingTrackedFiles;
    await writeFile(capture.manifestPath, `${JSON.stringify(legacy)}\n`);
    const before = await git(repo, "worktree", "list", "--porcelain");
    await assert.rejects(service.recoverParking({ workspacePath: repo, recoveryId: capture.manifest.recoveryId, confirm: true }), /historical capture/u);
    assert.equal(await git(repo, "worktree", "list", "--porcelain"), before);
    await assert.rejects(readFile(join(dirname(capture.manifestPath), "recovery.json")), { code: "ENOENT" });
  });
});
