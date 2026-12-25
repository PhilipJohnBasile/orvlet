// Run with: pnpm exec tsx --test packages/ui/test/gitPullRequestsViewedAndStack.row1780.test.tsx (from packages/ui)
// Ledger row 1780 (specs/github-review-inbox.md): in the PR changes view each file can be marked or unmarked as
// viewed through the user's gh, and a pull request of a stack shows the related pull requests' diffs and checks.
// The real Git Graph pane and GitHub service over a real repository and a fake gh.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createElement } from "react";
import test from "node:test";
import { createGitService } from "../../services/src/git/gitService.js";
import { gitGraphGitHubFixture } from "./gitGraphGitHubFixture.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "../../services/test/fixtures/gitRepoFixture.js";
import { mountWithGitService } from "./gitGraphDomHarness.js";

const pr = (number: number, title: string, base: string, head: string) => ({
  number, title, state: "OPEN", isDraft: false, url: `https://github.com/acme/widgets/pull/${number}`, baseRefName: base,
  headRefName: head, headRefOid: String(number).repeat(40).slice(0, 40), author: { login: "octo" }, reviewDecision: "REVIEW_REQUIRED",
  mergeable: "MERGEABLE", updatedAt: "2026-09-29T10:00:00Z", headRepository: { nameWithOwner: "acme/widgets" },
});
const PULL_REQUESTS = [pr(31, "Base change", "main", "feature-base"), pr(32, "Child change", "feature-base", "feature-child"), pr(40, "Lone change", "main", "lone")];

// Viewed marks live in $FAKE_GH_DIR/viewed.txt, one path per line, so the fake behaves like GitHub across reads.
const FAKE_GH = `#!/bin/sh
printf 'CALL %s\\n' "$*" >> "$FAKE_GH_DIR/calls.log"
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo "Logged in to github.com account fixture"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "token" ]; then echo "fixture-token"; exit 0; fi
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then
  case "$*" in
    *OrvletReviewInbox*) printf '%s' '{"data":{"search":{"nodes":'; cat "$FAKE_GH_DIR/prs.json"; printf '}}}'; exit 0 ;;
    *OrvletPullRequestReviewFiles*)
      printf '%s' '{"data":{"repository":{"pullRequest":{"files":{"nodes":['
      first=1
      for path in src/base.ts src/next.ts; do
        if grep -qx "$path" "$FAKE_GH_DIR/viewed.txt"; then state=VIEWED; else state=UNVIEWED; fi
        [ $first = 1 ] || printf ','
        first=0
        printf '{"path":"%s","viewerViewedState":"%s"}' "$path" "$state"
      done
      printf '%s' '],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}}}'
      exit 0 ;;
    *OrvletPullRequestId*) printf '%s' '{"data":{"repository":{"pullRequest":{"id":"PR_node_32"}}}}'; exit 0 ;;
    *OrvletMarkFileViewed*)
      path=$(printf '%s\\n' "$@" | sed -n 's/^path=//p'); echo "$path" >> "$FAKE_GH_DIR/viewed.txt"
      printf '%s' '{"data":{"markFileAsViewed":{"pullRequest":{"id":"PR_node_32"}}}}'; exit 0 ;;
    *OrvletUnmarkFileViewed*)
      path=$(printf '%s\\n' "$@" | sed -n 's/^path=//p'); grep -vx "$path" "$FAKE_GH_DIR/viewed.txt" > "$FAKE_GH_DIR/viewed.tmp"; mv "$FAKE_GH_DIR/viewed.tmp" "$FAKE_GH_DIR/viewed.txt"
      printf '%s' '{"data":{"unmarkFileAsViewed":{"pullRequest":{"id":"PR_node_32"}}}}'; exit 0 ;;
  esac
fi
echo "unexpected: $*" >&2
exit 2
`;

test("the changes view marks and unmarks a file as viewed and summarises the stack with diff and checks links", async () => {
  const restoreEnvironment = useFixtureGitEnvironment();
  const temporary = await makeTempDir("orvlet-git-viewed-stack-");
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
  await writeFile(join(ghDir, "viewed.txt"), "");
  await writeFile(join(ghDir, "calls.log"), "");
  const { githubService, forgeService } = gitGraphGitHubFixture(bin, ghDir);
  const ui = await mountWithGitService(createGitService({ githubService, forgeService }), async () => {
    const { GitGraphDialog } = await import("../src/git-graph/GitGraphDialog.js");
    return createElement(GitGraphDialog, { open: true, workspacePath: repo, onOpenChange: () => {} });
  });
  const { body, text, settle, click, clickElement } = ui;
  const toggleFor = (path: string) => body().querySelector(`[data-review-file-viewed-toggle="${path}"]`) as HTMLButtonElement | null;
  const rowState = (path: string) => body().querySelector(`[data-review-file="${path}"]`)?.textContent ?? "";
  try {
    await click("Pull requests");
    await click("Review inbox");
    await settle(() => body().querySelector('[data-pull-request="32"]') !== null, "inbox");
    await clickElement(body().querySelector('[data-review-files-toggle="32"]')!);
    await settle(() => body().querySelectorAll('[data-review-file]').length === 2, "files of #32");

    // The stack summary: #32 sits above #31, so #31's diff and checks are one click away.
    const summary = body().querySelector('[data-pr-summary="32"]')!;
    assert.ok(summary, "a pull request of a stack has a summary");
    assert.match(summary.textContent ?? "", /stack with 1 other pull request/u);
    const related = summary.querySelector('[data-related-pull-request="31"]')!;
    assert.equal(related.querySelector("a[aria-label='Diff of pull request #31']")?.getAttribute("href"), "https://github.com/acme/widgets/pull/31/files");
    assert.equal(related.querySelector("a[aria-label='Checks of pull request #31']")?.getAttribute("href"), "https://github.com/acme/widgets/pull/31/checks");

    // Marking: one click, one mutation, and the row reads Viewed.
    assert.match(rowState("src/next.ts"), /Unviewed/u);
    await clickElement(toggleFor("src/next.ts")!);
    await settle(() => /Viewed/u.test(rowState("src/next.ts")) && !/Unviewed/u.test(rowState("src/next.ts")), "marked viewed");
    assert.match(text(), /1 of 2 viewed|0 of 2 viewed/u);
    assert.equal(toggleFor("src/next.ts")?.textContent, "Mark as unviewed");
    await settle(() => toggleFor("src/next.ts")?.hasAttribute("disabled") === false, "viewed update finished");
    assert.equal((await readFile(join(ghDir, "viewed.txt"), "utf8")).trim(), "src/next.ts", "GitHub (the fake) holds the mark");
    // Unmarking.
    await clickElement(toggleFor("src/next.ts")!);
    await settle(() => /Unviewed/u.test(rowState("src/next.ts")), "unmarked");
    await settle(() => toggleFor("src/next.ts")?.hasAttribute("disabled") === false, "viewed update finished");
    assert.equal((await readFile(join(ghDir, "viewed.txt"), "utf8")).trim(), "");
    const calls = await readFile(join(ghDir, "calls.log"), "utf8");
    assert.equal(calls.match(/OrvletMarkFileViewed/gu)?.length, 1);
    assert.equal(calls.match(/OrvletUnmarkFileViewed/gu)?.length, 1);

    // A pull request outside any stack has no summary.
    await clickElement(body().querySelector('[data-review-files-toggle="40"]')!);
    await settle(() => body().querySelector('[data-review-files-toggle="40"][aria-expanded="true"]') !== null, "lone expanded");
    assert.equal(body().querySelector('[data-pr-summary="40"]'), null);
  } finally {
    await ui.unmount();
    restoreEnvironment();
    await temporary.cleanup();
  }
});
