// Real Git ref movement at the publication-to-journal boundary; no Git result is fabricated.
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitService } from "../src/git/gitService.js";
import { createGitBranchStackStore } from "../src/git/branchStackStore.js";
import {
  createGitCommandProvider,
  type GitCommandProvider,
} from "../src/git/providers/gitCommandProvider.js";
import {
  commitFiles,
  git,
  initRepo,
  makeTempDir,
  useFixtureGitEnvironment,
  writeRepoFile,
} from "./fixtures/gitRepoFixture.js";

const restoreEnv = useFixtureGitEnvironment();
test.after(restoreEnv);

type Mutation = "parent" | "child";

async function fixture(options: { mutation?: Mutation; conflict?: boolean; empty?: boolean }) {
  const dir = await makeTempDir("orvlet-row1427-pinned-completion-");
  const repo = await initRepo(join(dir.path, "repo"));
  const store = createGitBranchStackStore(() => join(dir.path, "host-data"));
  const base = await commitFiles(repo, "base", { "shared.txt": "base\n" });
  await git(repo, "switch", "-q", "-c", "feature");
  const featureHead = options.empty
    ? base
    : await commitFiles(repo, "feature", {
        "shared.txt": options.conflict ? "feature\n" : "base\n",
        "feature.txt": "feature\n",
      });
  await git(repo, "switch", "-q", "-c", "leaf");
  const leafHead = await commitFiles(repo, "leaf", { "leaf.txt": "leaf\n" });
  await git(repo, "switch", "-q", "main");
  const parentHead = await commitFiles(repo, "parent", {
    "shared.txt": options.conflict ? "parent\n" : "base\n",
    "parent.txt": "parent\n",
  });

  const production = createGitCommandProvider();
  let published = false;
  let mutationHead: string | null = null;
  let publishedHead: string | null = null;
  const commandProvider: GitCommandProvider = {
    resolveGitBinary: () => production.resolveGitBinary(),
    async run(command) {
      const result = await production.run(command);
      const checkout = command.args.indexOf("checkout");
      if (
        result.exitCode === 0 &&
        checkout >= 0 &&
        command.args[checkout + 1] === "--no-overwrite-ignore" &&
        command.args[checkout + 2] === "-B" &&
        command.args[checkout + 3] === "feature"
      ) {
        published = true;
        publishedHead = command.args[checkout + 4]!;
      }
      // Move an actual ref after Git returned the last publication parent check, before the
      // service receives that unchanged result and journals completion. All command output is real.
      if (
        published &&
        options.mutation &&
        mutationHead === null &&
        command.cwd === repo &&
        command.args.at(-1) === "refs/heads/main^{commit}" &&
        result.exitCode === 0
      ) {
        assert.equal(result.stdout.trim(), parentHead);
        const branch = options.mutation === "parent" ? "main" : "feature";
        const expected = options.mutation === "parent" ? parentHead : publishedHead!;
        const tree = await git(repo, "rev-parse", `${expected}^{tree}`);
        mutationHead = await git(
          repo,
          "commit-tree",
          tree,
          "-p",
          expected,
          "-m",
          "external ref move",
        );
        await git(repo, "update-ref", `refs/heads/${branch}`, mutationHead, expected);
      }
      return result;
    },
  };
  const service = createGitService({ branchStackStore: store, commandProvider });
  await service.setBranchStackParent({
    workspacePath: repo,
    branch: "feature",
    parentBranch: "main",
    expectedHeadCommitId: featureHead,
    expectedParentHeadCommitId: parentHead,
  });
  await service.setBranchStackParent({
    workspacePath: repo,
    branch: "leaf",
    parentBranch: "feature",
    expectedHeadCommitId: leafHead,
    expectedParentHeadCommitId: featureHead,
  });
  const plan = await service.previewBranchStackRestack({ workspacePath: repo, rootBranch: "main" });
  assert.deepEqual(
    plan.steps.map((step) => step.branch),
    ["feature", "leaf"],
  );
  return {
    dir,
    repo,
    store,
    service,
    plan,
    base,
    featureHead,
    leafHead,
    parentHead,
    mutationHead: () => mutationHead,
    publishedHead: () => publishedHead,
  };
}

async function assertRecovery(
  f: Awaited<ReturnType<typeof fixture>>,
  result: Awaited<ReturnType<typeof f.service.startBranchStackRestack>>,
  mutation: Mutation,
) {
  assert.ok(f.mutationHead(), "the actual ref-movement boundary was reached");
  assert.equal(result.status, "recovery-required", result.message);
  assert.equal(result.stepIndex, 0);
  assert.equal(result.currentBranch, "feature");
  assert.ok(result.currentWorktreePath);
  assert.equal((await stat(result.currentWorktreePath)).isDirectory(), true);
  assert.equal(
    await git(f.repo, "rev-parse", "leaf"),
    f.leafHead,
    "later descendants stay untouched",
  );
  assert.equal(
    await git(f.repo, "rev-parse", mutation === "parent" ? "main" : "feature"),
    f.mutationHead(),
  );
  if (mutation === "parent") {
    assert.equal(await git(f.repo, "rev-parse", "feature"), f.publishedHead());
    assert.equal(await git(f.repo, "merge-base", "feature", "main"), f.parentHead);
  }
  assert.equal(result.backups.length, 2);
  for (const backup of result.backups) {
    assert.equal(await git(f.repo, "rev-parse", backup.ref), backup.commitId);
    assert.equal(backup.commitId, backup.branch === "feature" ? f.featureHead : f.leafHead);
  }
  const reopened = createGitService({ branchStackStore: f.store });
  try {
    const state = await reopened.getBranchStackState({ workspacePath: f.repo });
    assert.equal(state.operation?.status, "recovery-required");
    assert.equal(state.operation?.stepIndex, 0);
    assert.equal(
      state.branches.find((branch) => branch.branch === "feature")?.baseCommitId,
      f.base,
    );
    assert.equal(
      state.branches.find((branch) => branch.branch === "leaf")?.baseCommitId,
      f.featureHead,
    );
    await assert.rejects(
      reopened.controlBranchStackRestack({
        workspacePath: f.repo,
        operationId: result.operationId,
        action: "continue",
        confirmed: true,
      }),
      /manual recovery/u,
    );
  } finally {
    reopened.disposeAll();
  }
}

for (const mutation of ["parent", "child"] as const) {
  test(`a ${mutation} ref moved after publication validation cannot become a completed journal step`, async () => {
    const f = await fixture({ mutation });
    try {
      const result = await f.service.startBranchStackRestack({
        workspacePath: f.repo,
        plan: f.plan,
        confirmed: true,
      });
      await assertRecovery(f, result, mutation);
    } finally {
      f.service.disposeAll();
      await f.dir.cleanup();
    }
  });
}

test("a no-commit child cannot adopt a parent moved between checkout validation and journal completion", async () => {
  const f = await fixture({ mutation: "parent", empty: true });
  try {
    assert.deepEqual(f.plan.steps[0]?.commits, []);
    const result = await f.service.startBranchStackRestack({
      workspacePath: f.repo,
      plan: f.plan,
      confirmed: true,
    });
    await assertRecovery(f, result, "parent");
  } finally {
    f.service.disposeAll();
    await f.dir.cleanup();
  }
});

test("conflict Continue preserves the pinned parent if it moves before completion is journaled", async () => {
  const f = await fixture({ mutation: "parent", conflict: true });
  try {
    const paused = await f.service.startBranchStackRestack({
      workspacePath: f.repo,
      plan: f.plan,
      confirmed: true,
    });
    assert.equal(paused.status, "conflicts", paused.message);
    assert.ok(paused.currentWorktreePath);
    assert.equal(f.mutationHead(), null);
    await writeRepoFile(paused.currentWorktreePath, "shared.txt", "resolved\n");
    await git(paused.currentWorktreePath, "add", "shared.txt");
    const result = await f.service.controlBranchStackRestack({
      workspacePath: f.repo,
      operationId: paused.operationId,
      action: "continue",
      confirmed: true,
    });
    await assertRecovery(f, result, "parent");
  } finally {
    f.service.disposeAll();
    await f.dir.cleanup();
  }
});

test("unchanged applied pins complete a two-level restack and persist each exact parent base", async () => {
  const f = await fixture({});
  try {
    const result = await f.service.startBranchStackRestack({
      workspacePath: f.repo,
      plan: f.plan,
      confirmed: true,
    });
    assert.equal(result.status, "completed", result.message);
    assert.equal(result.stepIndex, 2);
    assert.equal(f.mutationHead(), null);
    const feature = await git(f.repo, "rev-parse", "feature");
    const leaf = await git(f.repo, "rev-parse", "leaf");
    assert.notEqual(feature, f.featureHead);
    assert.notEqual(leaf, f.leafHead);
    assert.equal(await git(f.repo, "merge-base", "feature", "main"), f.parentHead);
    assert.equal(await git(f.repo, "merge-base", "leaf", "feature"), feature);
    const state = await f.service.getBranchStackState({ workspacePath: f.repo });
    assert.equal(
      state.branches.find((branch) => branch.branch === "feature")?.baseCommitId,
      f.parentHead,
    );
    assert.equal(state.branches.find((branch) => branch.branch === "leaf")?.baseCommitId, feature);
    assert.deepEqual(state.branches.map((branch) => branch.branch).sort(), [
      "feature",
      "leaf",
      "main",
    ]);
    assert.equal(result.backups.length, 2);
    for (const backup of result.backups)
      assert.equal(await git(f.repo, "rev-parse", backup.ref), backup.commitId);
  } finally {
    f.service.disposeAll();
    await f.dir.cleanup();
  }
});
