import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createElement } from "react";
import test from "node:test";
import { createGitService } from "../../services/src/git/gitService.js";
import { gitGraphGitHubFixture } from "./gitGraphGitHubFixture.js";
import {
  commitFiles,
  git,
  initRepo,
  makeTempDir,
  useFixtureGitEnvironment,
} from "../../services/test/fixtures/gitRepoFixture.js";
import { mountWithGitService } from "./gitGraphDomHarness.js";

const PULL_REQUESTS = [
  {
    number: 31,
    title: "Base change",
    state: "OPEN",
    isDraft: false,
    url: "https://github.com/acme/widgets/pull/31",
    baseRefName: "main",
    headRefName: "feature-base",
    headRefOid: "a".repeat(40),
    author: { login: "octo" },
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    updatedAt: "2026-09-29T10:00:00Z",
    headRepository: { nameWithOwner: "acme/widgets" },
  },
  {
    number: 32,
    title: "Child change",
    state: "OPEN",
    isDraft: false,
    url: "https://github.com/acme/widgets/pull/32",
    baseRefName: "feature-base",
    headRefName: "feature-child",
    headRefOid: "b".repeat(40),
    author: { login: "octo" },
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    updatedAt: "2026-09-29T11:00:00Z",
    headRepository: { nameWithOwner: "acme/widgets" },
  },
  {
    number: 33,
    title: "Fork contribution",
    state: "OPEN",
    isDraft: false,
    url: "https://github.com/acme/widgets/pull/33",
    baseRefName: "main",
    headRefName: "feature-fork",
    headRefOid: "c".repeat(40),
    author: { login: "outside" },
    reviewDecision: null,
    mergeable: "MERGEABLE",
    updatedAt: "2026-09-29T12:00:00Z",
    headRepository: { nameWithOwner: "contributor/widgets" },
  },
];

const AUTHORED_PULL_REQUESTS = PULL_REQUESTS.map((pullRequest) => ({
  ...pullRequest,
  title: `Authored: ${pullRequest.title}`,
}));

const FAKE_GH = `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo "Logged in to github.com account fixture"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "token" ]; then echo "fixture-token"; exit 0; fi
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then cat "$FAKE_GH_DIR/prs.json"; exit 0; fi
if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then
  case "$*" in
    *author:@me*) printf '%s' '{"data":{"search":{"nodes":'; cat "$FAKE_GH_DIR/authored-prs.json"; printf '}}}'; exit 0 ;;
    *OrvletReviewInbox*) printf '%s' '{"data":{"search":{"nodes":'; cat "$FAKE_GH_DIR/prs.json"; printf '}}}' ;;
    *OrvletPullRequestReviewFiles*) cat "$FAKE_GH_DIR/files.json" ;;
    *) echo "unexpected GraphQL request" >&2; exit 2 ;;
  esac
  exit 0
fi
echo "unexpected: $*" >&2
exit 2
`;

test("the Git Graph review inbox filters, marks viewed files, and groups a real branch stack", async () => {
  const restoreEnvironment = useFixtureGitEnvironment();
  const temporary = await makeTempDir("orvlet-git-review-inbox-");
  const repo = await initRepo(join(temporary.path, "repo"));
  await commitFiles(repo, "base", { "base.txt": "base\n" });
  await git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");
  const bin = join(temporary.path, "bin");
  const ghDir = join(temporary.path, "gh-data");
  await mkdir(bin);
  await mkdir(ghDir);
  await writeFile(join(bin, "gh"), FAKE_GH);
  await chmod(join(bin, "gh"), 0o755);
  await writeFile(join(ghDir, "prs.json"), JSON.stringify(PULL_REQUESTS));
  await writeFile(join(ghDir, "authored-prs.json"), JSON.stringify(AUTHORED_PULL_REQUESTS));
  await writeFile(
    join(ghDir, "files.json"),
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [
                { path: "src/base.ts", viewerViewedState: "VIEWED" },
                { path: "src/next.ts", viewerViewedState: "UNVIEWED" },
                { path: "src/changed.ts", viewerViewedState: "DISMISSED" },
              ],
              pageInfo: { hasNextPage: false, endCursor: "cursor-1" },
            },
          },
        },
      },
    }),
  );
  const { githubService, forgeService } = gitGraphGitHubFixture(bin, ghDir);
  const reviewIdentities: string[] = [];
  const listReviewInbox = githubService.listPullRequestReviewInbox.bind(githubService);
  githubService.listPullRequestReviewInbox = (request) => {
    reviewIdentities.push(request.workspaceIdentity ?? "");
    return listReviewInbox(request);
  };
  const workspaceIdentity = "remote-session:review-inbox-test";
  const ui = await mountWithGitService(createGitService({ githubService, forgeService }), async () => {
    const { GitGraphDialog } = await import("../src/git-graph/GitGraphDialog.js");
    return createElement(GitGraphDialog, {
      open: true,
      workspacePath: repo,
      workspaceIdentity,
      onOpenChange: () => {},
    });
  });
  const { body, text, settle, click } = ui;
  try {
    await click("Pull requests");
    await settle(
      () => body().querySelector('[data-pull-request="31"]') !== null,
      "repository list",
    );
    await click("Review inbox");
    await settle(() => body().querySelector('[data-pull-request="31"]') !== null, "review inbox");
    await click("Authored by me");
    await settle(() => text().includes("Authored: Child change"), "authored filter");
    assert.ok(reviewIdentities.every((identity) => identity === workspaceIdentity));
    await click("Stacked view");
    await settle(
      () => body().querySelector('[data-pull-request-stack="31"]') !== null,
      "stacked view",
    );
    const stack = body().querySelector('[data-pull-request-stack="31"]')!;
    assert.deepEqual(
      [...stack.querySelectorAll("[data-pull-request]")].map((item) =>
        item.getAttribute("data-pull-request"),
      ),
      ["31", "32"],
      "a child based on its parent PR branch appears after the parent",
    );
    assert.equal(
      body().querySelector('[data-pull-request-stack="33"]'),
      null,
      "a fork branch is not mistaken for a local stack",
    );

    await click("Changed files");
    await settle(
      () => body().querySelectorAll("[data-review-file]").length === 3,
      "review file states",
    );
    assert.match(text(), /Viewed/u);
    assert.match(text(), /Unviewed/u);
    assert.match(text(), /Changed since viewed/u);
  } finally {
    await ui.unmount();
    restoreEnvironment();
    await temporary.cleanup();
  }
});
