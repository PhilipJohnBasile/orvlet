// The stack pull request publisher against a real Git repository and a recording forge: one entry
// per descendant, parent before child, base = parent, and the top commit as the title
// (specs/git-branch-stacks.md, "Pull requests"). No network and no user repository.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { GitHubBranchPullRequestsRequest, GitHubBranchPullRequestOutcome, GitHubResult } from "@orvlet/shared";
import { createGitService } from "../src/git/gitService.js";
import { createGitBranchStackStore } from "../src/git/branchStackStore.js";
import {
  commitFiles,
  git,
  initRepo,
  makeTempDir,
  useFixtureGitEnvironment,
} from "./fixtures/gitRepoFixture.js";

const restoreEnv = useFixtureGitEnvironment();
test.after(restoreEnv);

type ForgeCall = GitHubBranchPullRequestsRequest;

async function fixture(outcomes?: GitHubBranchPullRequestOutcome[] | GitHubResult<GitHubBranchPullRequestOutcome[]>) {
  const dir = await makeTempDir("orvlet-git-stack-prs-");
  const repo = await initRepo(join(dir.path, "repo"));
  const dataRoot = join(dir.path, "host-data");
  await commitFiles(repo, "base", { "base.txt": "base\n" });
  await git(repo, "switch", "-q", "-c", "feature-a");
  const featureA = await commitFiles(repo, "Add alpha", { "alpha.txt": "alpha\n" });
  await git(repo, "switch", "-q", "-c", "feature-b");
  const featureB = await commitFiles(repo, "Add beta", { "beta.txt": "beta\n" });
  await git(repo, "switch", "-q", "main");
  const mainHead = await git(repo, "rev-parse", "main");
  const calls: ForgeCall[] = [];
  const reply: GitHubResult<GitHubBranchPullRequestOutcome[]> =
    outcomes && !Array.isArray(outcomes)
      ? outcomes
      : {
          ok: true,
          value:
            (outcomes as GitHubBranchPullRequestOutcome[] | undefined) ??
            [
              { head: "feature-a", base: "main", action: "created", number: 11, url: "https://github.com/acme/widgets/pull/11" },
              { head: "feature-b", base: "feature-a", action: "created", number: 12, url: "https://github.com/acme/widgets/pull/12" },
            ],
        };
  const github = {
    async createPullRequestsForBranches(request: GitHubBranchPullRequestsRequest) {
      calls.push(request);
      return reply;
    },
  };
  const service = createGitService({
    branchStackStore: createGitBranchStackStore(() => dataRoot),
    githubService: github as never,
  });
  await service.setBranchStackParent({
    workspacePath: repo,
    branch: "feature-a",
    parentBranch: "main",
    expectedHeadCommitId: featureA,
    expectedParentHeadCommitId: mainHead,
  });
  await service.setBranchStackParent({
    workspacePath: repo,
    branch: "feature-b",
    parentBranch: "feature-a",
    expectedHeadCommitId: featureB,
    expectedParentHeadCommitId: featureA,
  });
  return { dir, repo, service, calls, featureA, featureB, mainHead };
}

test("opens one pull request per descendant with base = parent and the top commit as title", async () => {
  const f = await fixture();
  try {
    const result = await f.service.openBranchStackPullRequests({
      workspacePath: f.repo,
      rootBranch: "main",
      draft: true,
      confirmed: true,
    });
    assert.equal(f.calls.length, 1);
    assert.deepEqual(
      f.calls[0]!.entries.map((entry) => [entry.head, entry.base, entry.title]),
      [
        ["feature-a", "main", "Add alpha"],
        ["feature-b", "feature-a", "Add beta"],
      ],
    );
    assert.equal(f.calls[0]!.draft, true);
    assert.deepEqual(
      result.pullRequests.map((pull) => [pull.branch, pull.parentBranch, pull.action, pull.number]),
      [
        ["feature-a", "main", "created", 11],
        ["feature-b", "feature-a", "created", 12],
      ],
    );
    assert.equal(
      result.message,
      "Opened 2 draft pull requests from main: feature-a → main (#11), feature-b → feature-a (#12).",
    );
  } finally {
    await f.dir.cleanup();
  }
});

test("a root without dependents is refused before the forge is called", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.service.openBranchStackPullRequests({
        workspacePath: f.repo,
        rootBranch: "feature-b",
        draft: false,
        confirmed: true,
      }),
      /has none, so there is no stack to open/u,
    );
    assert.equal(f.calls.length, 0);
  } finally {
    await f.dir.cleanup();
  }
});

test("the confirmed request is validated before the forge is called", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.service.openBranchStackPullRequests({
        workspacePath: f.repo,
        rootBranch: "main",
        draft: true,
      }),
      /confirmed/u,
    );
    assert.equal(f.calls.length, 0);
  } finally {
    await f.dir.cleanup();
  }
});

test("a forge error becomes the action's error", async () => {
  const f = await fixture({
    ok: false,
    error: { code: "failed", message: "Push feature-b before opening its pull request." },
  });
  try {
    await assert.rejects(
      f.service.openBranchStackPullRequests({
        workspacePath: f.repo,
        rootBranch: "main",
        draft: true,
        confirmed: true,
      }),
      /Push feature-b before opening its pull request\./u,
    );
  } finally {
    await f.dir.cleanup();
  }
});
