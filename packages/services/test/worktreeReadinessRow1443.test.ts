import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { createEnvironmentService } from "../src/environments/environmentService.js";
import { createMemoryProjectEnvironmentRecordStore } from "../src/environments/environmentTrustStore.js";
import { setGitRepositoryTrustResolver } from "../src/git/repositoryTrustRegistry.js";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (
    await exec("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    })
  ).stdout.trim();

async function fixture(t: test.TestContext, script?: string) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row1443-")));
  const repo = join(base, "repo");
  await mkdir(join(repo, ".orvlet"), { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "answer.txt"), "41\n");
  if (script)
    await writeFile(
      join(repo, ".orvlet", "environment.toml"),
      `version = 1\n[setup]\nscript = '''${script}'''\n`,
    );
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "fixture");
  setGitRepositoryTrustResolver(async () => "trusted");
  const records = createMemoryProjectEnvironmentRecordStore();
  const environment = createEnvironmentService({
    records,
    folderTrust: { isAutomationAllowed: async () => true },
    baseEnv: { PATH: process.env.PATH },
  });
  const make = (hooks = environment) =>
    createGitWorktreeService({
      managedRoot: () => join(base, "worktrees"),
      environmentHooks: hooks,
      parkingActivity: async () => ({ busy: false }),
    });
  t.after(async () => {
    await environment.disposeAllAndWait();
    setGitRepositoryTrustResolver(null);
    await rm(base, { recursive: true, force: true });
  });
  const enable = async () => {
    const current = await environment.getProjectEnvironment({ workspacePath: repo });
    assert.equal(current.file.status, "ok");
    await environment.enableProjectEnvironment({
      workspacePath: repo,
      contentHash: current.file.status === "ok" ? current.file.contentHash : "",
    });
  };
  return { base, repo, environment, records, make, enable };
}

test("slow trusted setup stays journaled and only becomes Ready after actual process success", async (t) => {
  const f = await fixture(
    t,
    'while [ ! -e "$ORVLET_SOURCE_WORKSPACE_PATH/../release" ]; do sleep 0.02; done',
  );
  await f.enable();
  const service = f.make();
  const result = await service.create({ workspacePath: f.repo, taskId: "slow" });
  assert.equal(result.environmentSetup?.status, "started");
  assert.equal(
    (await service.getReadiness({ workspacePath: result.worktreePath }))?.phase,
    "setup",
  );
  const metadata = JSON.parse(
    await readFile(join(dirname(result.worktreePath), ".meta", "slow.json"), "utf8"),
  );
  assert.equal(metadata.readiness.phase, "setup");
  assert.ok(metadata.readiness.setupContentHash);
  assert.equal(
    JSON.stringify(metadata).includes("while ["),
    false,
    "raw setup commands/output are not journaled",
  );
  await writeFile(join(f.base, "release"), "release\n");
  const ready = await service.getReadiness({ workspacePath: result.worktreePath }, true);
  assert.equal(ready?.phase, "ready");
  assert.equal(ready?.checkoutDirty, false);
  assert.equal(
    await service.getReadiness({
      workspacePath: result.worktreePath,
      workspaceIdentity: "remote:ssh:fixture:/same/path",
    }),
    null,
  );
});

test("verified recovery enters durable readiness only after restore and does not relaunch setup on retry", async (t) => {
  const f = await fixture(t, 'if [ "$(basename "$ORVLET_WORKTREE_PATH")" != source ]; then test "$(cat answer.txt)" = recovered || exit 8; echo launch >> "$ORVLET_SOURCE_WORKSPACE_PATH/../launches"; while [ ! -e "$ORVLET_SOURCE_WORKSPACE_PATH/../release" ]; do sleep 0.02; done; fi');
  await f.enable();
  const service = f.make();
  const source = await service.create({ workspacePath: f.repo, taskId: "source" });
  assert.equal((await service.getReadiness({ workspacePath: source.worktreePath }, true))?.phase, "ready");
  await writeFile(join(source.worktreePath, "answer.txt"), "recovered\n");
  const capture = await service.prepareParking({ workspacePath: f.repo, worktreePath: source.worktreePath, confirm: true });
  const request = { workspacePath: f.repo, recoveryId: capture.manifest.recoveryId, confirm: true as const };
  const recovered = await service.recoverParking(request);
  assert.equal(recovered.checkout.environmentSetup?.status, "started");
  const state = await service.getReadiness({ workspacePath: recovered.checkout.worktreePath });
  assert.equal(state?.phase, "setup");
  assert.equal(state?.recoveryId, capture.manifest.recoveryId);
  assert.ok(state?.runId);
  assert.ok(state?.setupContentHash);
  const journalPath = join(dirname(capture.manifestPath), "recovery.json");
  const journal = await readFile(journalPath, "utf8");
  await writeFile(journalPath, "unreadable journal");
  const blocked = await service.getReadiness({ workspacePath: recovered.checkout.worktreePath });
  assert.equal(blocked?.phase, "blocked");
  await writeFile(journalPath, journal);
  await assert.rejects(service.retrySetup({ workspacePath: recovered.checkout.worktreePath, expectedGeneration: blocked!.generation }), /still running/u);
  assert.equal((await service.getReadiness({ workspacePath: recovered.checkout.worktreePath }))?.phase, "setup");
  assert.equal((await service.recoverParking(request)).alreadyRecovered, true);
  await writeFile(join(f.base, "release"), "release\n");
  const ready = await service.getReadiness({ workspacePath: recovered.checkout.worktreePath }, true);
  assert.equal(ready?.phase, "ready");
  assert.equal(ready?.checkoutDirty, true);
  assert.equal(await readFile(join(f.base, "launches"), "utf8"), "launch\n");
  assert.equal(await readFile(join(source.worktreePath, "answer.txt"), "utf8"), "recovered\n");
  await writeFile(journalPath, "unreadable journal");
  const held = await service.getReadiness({ workspacePath: recovered.checkout.worktreePath });
  assert.equal(held?.phase, "blocked");
  await assert.rejects(service.retrySetup({ workspacePath: recovered.checkout.worktreePath, expectedGeneration: held!.generation }));
  await writeFile(journalPath, journal);
});

test("failed setup survives service recovery; changed content refuses retry until exact re-enablement", async (t) => {
  const f = await fixture(t, "exit 9");
  await f.enable();
  const created = await f.make().create({ workspacePath: f.repo, taskId: "failed" });
  const service = f.make();
  const failed = await service.getReadiness({ workspacePath: created.worktreePath }, true);
  assert.equal(failed?.phase, "blocked");
  assert.equal(failed?.reason, "setup-failed");
  await writeFile(
    join(f.repo, ".orvlet", "environment.toml"),
    "version = 1\n[setup]\nscript = 'true'\n",
  );
  await assert.rejects(
    service.retrySetup({
      workspacePath: created.worktreePath,
      expectedGeneration: failed!.generation,
    }),
    /exact current environment/u,
  );
  await f.enable();
  const retry = await service.retrySetup({
    workspacePath: created.worktreePath,
    expectedGeneration: failed!.generation,
  });
  assert.notEqual(retry.generation, failed!.generation);
  await assert.rejects(
    service.retrySetup({
      workspacePath: created.worktreePath,
      expectedGeneration: failed!.generation,
    }),
    /changed/u,
  );
  assert.equal(
    (await service.getReadiness({ workspacePath: created.worktreePath }, true))?.phase,
    "ready",
  );
});

test("a lost Host run becomes Interrupted and explicit retry creates one new generation", async (t) => {
  const f = await fixture(
    t,
    'while [ ! -e "$ORVLET_SOURCE_WORKSPACE_PATH/../release" ]; do sleep 0.02; done',
  );
  await f.enable();
  const created = await f.make().create({ workspacePath: f.repo, taskId: "restart" });
  const runId =
    created.environmentSetup?.status === "started" ? created.environmentSetup.run.runId : "";
  const recoveredEnvironment = createEnvironmentService({
    records: f.records,
    folderTrust: { isAutomationAllowed: async () => true },
    baseEnv: { PATH: process.env.PATH },
  });
  t.after(() => recoveredEnvironment.disposeAllAndWait());
  await f.environment.disposeAllAndWait();
  const recovered = f.make(recoveredEnvironment);
  const interrupted = await recovered.getReadiness({ workspacePath: created.worktreePath });
  assert.equal(interrupted?.phase, "interrupted");
  assert.equal(interrupted?.runId, runId);
  await writeFile(join(f.base, "release"), "release\n");
  const retried = await recovered.retrySetup({
    workspacePath: created.worktreePath,
    expectedGeneration: interrupted!.generation,
  });
  const [ready1, ready2] = await Promise.all([
    recovered.getReadiness({ workspacePath: created.worktreePath }, true),
    recovered.getReadiness({ workspacePath: created.worktreePath }, true),
  ]);
  assert.equal(ready1?.generation, retried.generation);
  assert.equal(ready2?.generation, retried.generation);
  assert.equal(ready1?.phase, "ready");
});

test("required seed omission blocks Ready; explicit retry preserves existing identical copies", async (t) => {
  const f = await fixture(t);
  // Only Git-ignored files are copied (specs/worktrees.md, ".worktreeinclude").
  await writeFile(join(f.repo, ".gitignore"), "*.env\n");
  await writeFile(join(f.repo, ".worktreeinclude"), "seed.env\nmissing.env\n");
  await writeFile(join(f.repo, "seed.env"), "fixture=yes\n");
  const service = f.make();
  const created = await service.create({
    workspacePath: f.repo,
    taskId: "copy",
    copyIncludedFiles: true,
  });
  const blocked = await service.getReadiness({ workspacePath: created.worktreePath });
  assert.equal(blocked?.reason, "copy-failed");
  assert.equal(blocked?.phase, "blocked");
  await writeFile(join(f.repo, "missing.env"), "present=yes\n");
  await service.retrySetup({
    workspacePath: created.worktreePath,
    expectedGeneration: blocked!.generation,
  });
  assert.equal(
    (await service.getReadiness({ workspacePath: created.worktreePath }))?.phase,
    "ready",
  );
  assert.equal(await readFile(join(created.worktreePath, "seed.env"), "utf8"), "fixture=yes\n");
  assert.equal(await readFile(join(created.worktreePath, "missing.env"), "utf8"), "present=yes\n");
});

test("missing clean checkout repair retains identity and refuses moved head, occupied path and known WIP", async (t) => {
  const f = await fixture(t);
  const service = f.make();
  const created = await service.create({ workspacePath: f.repo, taskId: "repair" });
  const original = await service.getReadiness({ workspacePath: created.worktreePath });
  await rm(created.worktreePath, { recursive: true });
  const missing = await service.getReadiness({ workspacePath: created.worktreePath });
  assert.equal(missing?.phase, "missing-checkout");
  const repaired = await service.repairCheckout({
    workspacePath: created.worktreePath,
    expectedGeneration: missing!.generation,
    confirmCommittedFilesOnly: true,
  });
  assert.equal(repaired.phase, "ready");
  assert.equal(await git(created.worktreePath, "rev-parse", "HEAD"), original!.checkoutHead);
  assert.equal(await git(created.worktreePath, "branch", "--show-current"), created.branch);
  const metadata = (await service.list({ workspacePath: f.repo })).worktrees.find(
    (w) => w.path === created.worktreePath,
  )!.metadata!;
  assert.equal(metadata.taskId, created.metadata.taskId);
  assert.equal(metadata.worktreePath, created.worktreePath);
  await assert.rejects(
    service.repairCheckout({
      workspacePath: created.worktreePath,
      expectedGeneration: repaired.generation,
      confirmCommittedFilesOnly: true,
    }),
    /occupied/u,
  );
  await writeFile(join(created.worktreePath, "answer.txt"), "42\n");
  const dirty = await service.getReadiness({ workspacePath: created.worktreePath });
  await rm(created.worktreePath, { recursive: true });
  await assert.rejects(
    service.repairCheckout({
      workspacePath: created.worktreePath,
      expectedGeneration: dirty!.generation,
      confirmCommittedFilesOnly: true,
    }),
    /clean recovery point/u,
  );
});

test("a changed surviving branch or stale generation cannot be repaired", async (t) => {
  const f = await fixture(t);
  const service = f.make();
  const created = await service.create({ workspacePath: f.repo, taskId: "moved" });
  const state = await service.getReadiness({ workspacePath: created.worktreePath });
  await rm(created.worktreePath, { recursive: true });
  await git(f.repo, "commit", "--allow-empty", "-q", "-m", "another head");
  await git(
    f.repo,
    "update-ref",
    `refs/heads/${created.branch}`,
    await git(f.repo, "rev-parse", "HEAD"),
  );
  await assert.rejects(
    service.repairCheckout({
      workspacePath: created.worktreePath,
      expectedGeneration: "stale",
      confirmCommittedFilesOnly: true,
    }),
    /changed/u,
  );
  await assert.rejects(
    service.repairCheckout({
      workspacePath: created.worktreePath,
      expectedGeneration: state!.generation,
      confirmCommittedFilesOnly: true,
    }),
    /branch moved/u,
  );
});

test("running setup cannot retry and a replaced checkout cannot execute setup or become Ready", async (t) => {
  const f = await fixture(
    t,
    'while [ ! -e "$ORVLET_SOURCE_WORKSPACE_PATH/../release" ]; do sleep 0.02; done',
  );
  await f.enable();
  const service = f.make();
  const created = await service.create({ workspacePath: f.repo, taskId: "owner" });
  const running = await service.getReadiness({ workspacePath: created.worktreePath });
  await assert.rejects(
    service.retrySetup({
      workspacePath: created.worktreePath,
      expectedGeneration: running!.generation,
    }),
    /still running/u,
  );
  await writeFile(join(f.base, "release"), "release\n");
  const ready = await service.getReadiness({ workspacePath: created.worktreePath }, true);
  await git(created.worktreePath, "checkout", "--detach", "-q");
  const replaced = await service.getReadiness({ workspacePath: created.worktreePath });
  assert.equal(replaced?.phase, "blocked");
  assert.equal(replaced?.reason, "metadata-invalid");
  await assert.rejects(
    service.retrySetup({
      workspacePath: created.worktreePath,
      expectedGeneration: ready!.generation,
    }),
    /no longer matches/u,
  );
});

test("a destination symlink is refused before required copy creates folders outside the checkout", async (t) => {
  const f = await fixture(t);
  const { symlink } = await import("node:fs/promises");
  const outside = join(f.base, "outside");
  await mkdir(outside);
  await symlink(outside, join(f.repo, "escape"));
  await git(f.repo, "add", "escape");
  await git(f.repo, "commit", "-q", "-m", "tracked symlink fixture");
  await mkdir(join(f.repo, "seeds", "nested"), { recursive: true });
  await writeFile(join(f.repo, "seeds", "nested", "seed.env"), "fixture=yes\n");
  await writeFile(join(f.repo, ".gitignore"), "seeds/\n");
  await writeFile(join(f.repo, ".worktreeinclude"), "seeds/nested/seed.env\n");
  const service = f.make();
  const created = await service.create({
    workspacePath: f.repo,
    taskId: "symlink",
    copyIncludedFiles: true,
  });
  const ready = await service.getReadiness({ workspacePath: created.worktreePath });
  await rm(join(created.worktreePath, "seeds"), { recursive: true });
  await symlink(outside, join(created.worktreePath, "seeds"));
  await service.retrySetup({
    workspacePath: created.worktreePath,
    expectedGeneration: ready!.generation,
  });
  const blocked = await service.getReadiness({ workspacePath: created.worktreePath });
  assert.equal(blocked?.reason, "copy-failed");
  await assert.rejects(readFile(join(outside, "nested", "seed.env")), { code: "ENOENT" });
});

test("unreadable or absent metadata in the managed root cannot silently bypass readiness", async (t) => {
  const f = await fixture(t);
  const service = f.make();
  const created = await service.create({ workspacePath: f.repo, taskId: "metadata" });
  const metadataPath = join(dirname(created.worktreePath), ".meta", "metadata.json");
  await writeFile(metadataPath, "{invalid fixture\n");
  await assert.rejects(
    service.getReadiness({ workspacePath: created.worktreePath }),
    /metadata is unreadable/u,
  );
  await rm(metadataPath);
  await assert.rejects(
    service.getReadiness({ workspacePath: created.worktreePath }),
    /metadata is unreadable/u,
  );
});

test("recovery from the setup journal window without a run id becomes Interrupted instead of polling forever", async (t) => {
  const f = await fixture(t);
  const created = await f.make().create({ workspacePath: f.repo, taskId: "journal-window" });
  const metadataPath = join(dirname(created.worktreePath), ".meta", "journal-window.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  const originalGeneration = metadata.readiness.generation;
  metadata.readiness.phase = "setup";
  metadata.readiness.reason = "running";
  delete metadata.readiness.runId;
  await writeFile(metadataPath, `${JSON.stringify(metadata)}\n`);
  const recovered = f.make();
  const interrupted = await recovered.getReadiness({ workspacePath: created.worktreePath }, true);
  assert.equal(interrupted?.phase, "interrupted");
  assert.notEqual(interrupted?.generation, originalGeneration);
  await assert.rejects(recovered.retrySetup({ workspacePath: created.worktreePath, expectedGeneration: originalGeneration }), /changed/u);
  const retried = await recovered.retrySetup({ workspacePath: created.worktreePath, expectedGeneration: interrupted!.generation });
  assert.equal(retried.phase, "ready");
});

test("an existing unreadable include configuration blocks required copying instead of Ready", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.repo, ".worktreeinclude"));
  const service = f.make();
  const created = await service.create({ workspacePath: f.repo, taskId: "unreadable-include", copyIncludedFiles: true });
  assert.equal(created.skippedIncludes[0]?.entry, ".worktreeinclude");
  const blocked = await service.getReadiness({ workspacePath: created.worktreePath });
  assert.equal(blocked?.phase, "blocked");
  assert.equal(blocked?.reason, "copy-failed");
  const retried = await service.retrySetup({ workspacePath: created.worktreePath, expectedGeneration: blocked!.generation });
  assert.equal(retried.phase, "blocked");
  assert.equal(retried.reason, "copy-failed");
});
