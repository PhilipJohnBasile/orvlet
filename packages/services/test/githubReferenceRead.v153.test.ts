import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubService } from "../src/git/githubService.js";
import type { IGitService } from "../src/git/git.js";
import { createGitHubReferenceReader } from "../src/orvlet-agent/githubReferenceRead.js";

const workspace = {
  workspacePath: "/work/project",
  workspaceIdentity: "github.com:owner/project",
  remoteSessionId: "remote-session-7",
  workspaceKey: "workspace-key-7",
};

function fakeGit(overrides: Partial<Pick<IGitService, "getIssueRepository" | "previewIssue">> = {}) {
  const getIssueRepository = overrides.getIssueRepository ?? (async () => ({ host: "github.com", path: "owner/project" }));
  const previewIssue = overrides.previewIssue ?? (async () => ({
    repository: { host: "github.com", path: "owner/project" },
    number: 42,
    title: "Issue title",
    state: "OPEN",
    url: "https://github.com/owner/project/issues/42",
    body: "Issue body",
    updatedAt: "2026-09-30T12:00:00Z",
    digest: "digest",
  }));
  return { getIssueRepository, previewIssue } as unknown as Pick<IGitService, "getIssueRepository" | "previewIssue">;
}

test("issue read uses the Host Git service and carries workspace identity", async () => {
  const calls: unknown[] = [];
  const reader = createGitHubReferenceReader({
    git: fakeGit({
      getIssueRepository: async (input) => {
        calls.push(input);
        return { host: "github.com", path: "owner/project" };
      },
      previewIssue: async (input) => {
        calls.push(input);
        return {
          repository: input.repository,
          number: input.number,
          title: "Issue title",
          state: "OPEN",
          url: "https://github.com/owner/project/issues/42",
          body: "Issue body",
          updatedAt: "2026-09-30T12:00:00Z",
          digest: "digest",
        };
      },
    }),
    github: {} as unknown as Pick<GitHubService, "viewPullRequestForCheckout">,
  });

  const document = await reader({
    workspace,
    reference: { kind: "github", scheme: "issue", number: 42 },
  });

  assert.equal(document.scheme, "issue");
  assert.equal(document.body, "Issue body");
  assert.deepEqual(calls[0], {
    workspacePath: workspace.workspacePath,
    workspaceIdentity: workspace.workspaceIdentity,
    forge: "github",
  });
  assert.deepEqual(calls[1], {
    workspacePath: workspace.workspacePath,
    workspaceIdentity: workspace.workspaceIdentity,
    forge: "github",
    repository: { host: "github.com", path: "owner/project" },
    number: 42,
  });
});

test("qualified references cannot select another repository", async () => {
  let previewCalls = 0;
  const reader = createGitHubReferenceReader({
    git: fakeGit({
      previewIssue: async () => {
        previewCalls += 1;
        throw new Error("must not fetch another repository");
      },
    }),
    github: {} as unknown as Pick<GitHubService, "viewPullRequestForCheckout">,
  });

  await assert.rejects(
    reader({ workspace, reference: { kind: "github", scheme: "issue", owner: "other", repo: "repo", number: 4 } }),
    /does not match this workspace/u,
  );
  assert.equal(previewCalls, 0);
});

test("PR reads use GitHubService and refuse bodies above the 128 KiB limit", async () => {
  let calls = 0;
  const reader = createGitHubReferenceReader({
    git: fakeGit(),
    github: {
      async viewPullRequestForCheckout(input) {
        calls += 1;
        assert.equal(input.pullRequest, "17");
        return {
          ok: true,
          value: {
            repository: { host: "github.com", owner: "owner", repo: "project", remoteName: "origin", isEnterprise: false },
            number: 17,
            title: "PR title",
            body: "x".repeat(128 * 1024 + 1),
            url: "https://github.com/owner/project/pull/17",
            state: "OPEN",
            author: "contributor",
            headRefName: "feature",
            headRefOid: null,
            baseRefName: "main",
            additions: 1,
            deletions: 0,
            changedFiles: 1,
            files: [],
          },
        };
      },
    } as unknown as Pick<GitHubService, "viewPullRequestForCheckout">,
  });

  await assert.rejects(
    reader({ workspace, reference: { kind: "github", scheme: "pr", number: 17 } }),
    /body exceeds the 128 KiB read limit/u,
  );
  assert.equal(calls, 1);
});
