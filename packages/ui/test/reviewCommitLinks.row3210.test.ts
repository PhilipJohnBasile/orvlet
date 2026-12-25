// Row 3210 (specs/review-and-diff.md, "Commit links from supported hosts"): recognise commit
// addresses from the supported forges, then choose the diff pane, the pull request, or the normal
// link route.
import assert from "node:assert/strict";
import test from "node:test";
import { parseReviewCommitLink } from "@orvlet/shared";
import {
  registerReviewCommitLinkHandler,
  routeReviewCommitLink,
  tryOpenReviewCommitLink,
} from "../src/GitPane/reviewCommitLinks.js";

const SHA = "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";

test("row 3210: commit addresses are recognised only on supported hosts", () => {
  assert.deepEqual(parseReviewCommitLink(`https://github.com/acme/widgets/commit/${SHA}`), {
    host: "github.com",
    repository: "acme/widgets",
    sha: SHA,
  });
  assert.deepEqual(parseReviewCommitLink(`https://github.com/acme/widgets/pull/42/commits/${SHA}`), {
    host: "github.com",
    repository: "acme/widgets",
    sha: SHA,
    pullRequestNumber: 42,
    pullRequestUrl: "https://github.com/acme/widgets/pull/42",
  });
  assert.deepEqual(parseReviewCommitLink(`https://gitlab.com/group/sub/project/-/commit/${SHA}`), {
    host: "gitlab.com",
    repository: "group/sub/project",
    sha: SHA,
  });
  assert.equal(parseReviewCommitLink(`https://bitbucket.org/acme/widgets/commits/${SHA}`)?.repository, "acme/widgets");
  assert.equal(parseReviewCommitLink(`https://codeberg.org/acme/widgets/commit/${SHA}`)?.repository, "acme/widgets");
  assert.equal(parseReviewCommitLink(`https://git.cafe/acme/widgets/commit/${SHA}`)?.repository, "acme/widgets");
  assert.equal(
    parseReviewCommitLink(`https://dev.azure.com/acme/project/_git/widgets/commit/${SHA}`)?.repository,
    "acme/project/_git/widgets",
  );
  assert.equal(parseReviewCommitLink(`https://example.test/acme/widgets/commit/${SHA}`), null);
  assert.equal(
    parseReviewCommitLink(`https://example.test/acme/widgets/commit/${SHA}`, { knownHost: true })?.repository,
    "acme/widgets",
  );
  assert.equal(parseReviewCommitLink(`https://github.com/acme/widgets/issues/1`), null);
  assert.equal(parseReviewCommitLink(`https://github.com/acme/widgets/commit/abc`), null);
});

test("row 3210: a local commit opens the diff pane, a missing PR commit opens its pull request", async () => {
  const local = await routeReviewCommitLink({
    url: `https://github.com/acme/widgets/commit/${SHA}`,
    resolveCommit: async () => ({ local: true, commit: SHA, parent: null }),
  });
  assert.equal(local.kind, "diff");
  assert.equal(local.kind === "diff" ? local.sha : null, SHA);

  const unavailablePr = await routeReviewCommitLink({
    url: `https://github.com/acme/widgets/pull/42/commits/${SHA}`,
    resolveCommit: async () => ({ local: false, commit: null, parent: null }),
  });
  assert.deepEqual(unavailablePr, {
    kind: "pull-request",
    url: "https://github.com/acme/widgets/pull/42",
  });

  const unavailablePlain = await routeReviewCommitLink({
    url: `https://github.com/acme/widgets/commit/${SHA}`,
    resolveCommit: async () => ({ local: false, commit: null, parent: null }),
  });
  assert.deepEqual(unavailablePlain, { kind: "external" });

  const unsupported = await routeReviewCommitLink({
    url: `https://example.test/acme/widgets/commit/${SHA}`,
    resolveCommit: async () => {
      throw new Error("must not read an unsupported host");
    },
  });
  assert.deepEqual(unsupported, { kind: "external" });
});

test("row 3210: the renderer calls the registered workspace handler and falls back when absent", async () => {
  assert.deepEqual(await tryOpenReviewCommitLink({ url: "https://github.com/a/b/commit/x", workspacePath: "/w" }), {
    handled: false,
  });
  const seen: string[] = [];
  const dispose = registerReviewCommitLinkHandler(async (request) => {
    seen.push(`${request.workspacePath}:${request.url}`);
    return { handled: false, redirectUrl: "https://github.com/a/b/pull/1" };
  });
  try {
    assert.deepEqual(await tryOpenReviewCommitLink({ url: "https://github.com/a/b/commit/x", workspacePath: "/w" }), {
      handled: false,
      redirectUrl: "https://github.com/a/b/pull/1",
    });
    assert.deepEqual(seen, ["/w:https://github.com/a/b/commit/x"]);
  } finally {
    dispose();
  }
  assert.deepEqual(await tryOpenReviewCommitLink({ url: "https://github.com/a/b/commit/x", workspacePath: "/w" }), {
    handled: false,
  });
});

test("row 3210: supported PR/MR forms preserve their enclosing request without forge credentials", async () => {
  for (const [url, fallback] of [
    [`https://github.com/acme/widgets/commits/${SHA}`, null],
    [`https://gitlab.com/group/sub/project/-/merge_requests/7/commits/${SHA}`, "https://gitlab.com/group/sub/project/-/merge_requests/7"],
    [`https://gitlab.com/group/sub/project/-/merge_requests/7/diffs?commit_id=${SHA}`, "https://gitlab.com/group/sub/project/-/merge_requests/7"],
    [`https://bitbucket.org/acme/widgets/pull-requests/8/commits/${SHA}`, "https://bitbucket.org/acme/widgets/pull-requests/8"],
    [`https://dev.azure.com/acme/project/_git/widgets/pullrequest/9?commit=${SHA}`, "https://dev.azure.com/acme/project/_git/widgets/pullrequest/9"],
    [`http://forge.example.test:3000/Acme/Widgets/pulls/2/commits/${SHA}`, "http://forge.example.test:3000/Acme/Widgets/pulls/2"],
  ] as const) {
    const parsed = parseReviewCommitLink(url, { knownHost: true });
    assert.equal(parsed?.sha, SHA, url);
    assert.equal(parsed?.pullRequestUrl ?? null, fallback);
    const route = await routeReviewCommitLink({ url, knownHost: true, resolveCommit: async () => ({ local: false, commit: null, parent: null }) });
    assert.deepEqual(route, fallback ? { kind: "pull-request", url: fallback } : { kind: "external" });
  }
});
