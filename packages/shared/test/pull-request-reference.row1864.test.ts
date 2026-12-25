// Run with: pnpm exec tsx --test packages/shared/test/pull-request-reference.row1864.test.ts
// Pull request references and created-pull-request detection (specs/session-pull-request-links.md; ledger row 1864).
import assert from "node:assert/strict";
import test from "node:test";
import {
  detectCreatedPullRequest,
  formatPullRequestLink,
  parsePullRequestReference,
  pullRequestLinkFromUrl,
  pullRequestLinkMatches,
} from "../src/pull-request-reference.ts";

test("a pasted address, owner/repo#N or number is understood; anything else is not", () => {
  assert.deepEqual(parsePullRequestReference("https://github.com/acme/widgets/pull/42"), { kind: "full", host: "github.com", owner: "acme", repo: "widgets", number: 42 });
  assert.deepEqual(parsePullRequestReference("  https://GitHub.com/acme/widgets/pull/42/files?diff=split#top "), { kind: "full", host: "github.com", owner: "acme", repo: "widgets", number: 42 });
  assert.deepEqual(parsePullRequestReference("https://git.example.com:8443/team/app.v2/pull/7"), { kind: "full", host: "git.example.com", owner: "team", repo: "app.v2", number: 7 });
  assert.deepEqual(parsePullRequestReference("acme/widgets#42"), { kind: "full", owner: "acme", repo: "widgets", number: 42 });
  assert.deepEqual(parsePullRequestReference("#42"), { kind: "number", number: 42 });
  assert.deepEqual(parsePullRequestReference("42"), { kind: "number", number: 42 });
  assert.deepEqual(parsePullRequestReference("PR 42"), { kind: "number", number: 42 });
  for (const text of ["", "sess_abc123", "ses-9f2", "https://github.com/acme/widgets/issues/42", "https://github.com/acme/widgets/pull/", "0", "#0", "42abc", "not a pr", "javascript:alert(1)", "x".repeat(800)]) {
    assert.equal(parsePullRequestReference(text), undefined, text.slice(0, 40));
  }
});

test("links match on host, repository and number; a bare number matches any repository", () => {
  const link = pullRequestLinkFromUrl("https://github.com/Acme/Widgets/pull/42")!;
  assert.equal(formatPullRequestLink(link), "Acme/Widgets#42");
  assert.equal(link.url, "https://github.com/Acme/Widgets/pull/42");
  const ref = (text: string) => parsePullRequestReference(text)!;
  assert.equal(pullRequestLinkMatches(link, ref("https://github.com/acme/widgets/pull/42")), true, "case-insensitive");
  assert.equal(pullRequestLinkMatches(link, ref("acme/widgets#42")), true);
  assert.equal(pullRequestLinkMatches(link, ref("#42")), true);
  assert.equal(pullRequestLinkMatches(link, ref("#43")), false);
  assert.equal(pullRequestLinkMatches(link, ref("other/widgets#42")), false);
  assert.equal(pullRequestLinkMatches(link, ref("https://git.example.com/acme/widgets/pull/42")), false, "another host");
});

test("gh pr create with a printed address creates a link; nothing else does", () => {
  const url = "https://github.com/acme/widgets/pull/42";
  assert.equal(detectCreatedPullRequest("gh pr create --title x --body y", `Creating pull request for topic into main\n\n${url}\n`)?.number, 42);
  assert.equal(detectCreatedPullRequest("git push -u origin topic && gh pr create --fill", `remote: ...\n${url}\n`)?.url, url);
  assert.equal(detectCreatedPullRequest("gh -R acme/widgets pr create --fill", url)?.owner, "acme");
  assert.equal(detectCreatedPullRequest("gh pr create --fill", `Warning: 1 uncommitted change\nhttps://github.com/acme/widgets/pull/41\nhttps://github.com/acme/widgets/pull/42\n`)?.number, 42, "the last address is the new pull request");
  assert.equal(detectCreatedPullRequest("/opt/homebrew/bin/gh pr create --fill", url)?.number, 42, "gh by absolute path");
  assert.equal(detectCreatedPullRequest("gh pr view 42", url), undefined, "viewing is not creating");
  assert.equal(detectCreatedPullRequest("gh pr list", url), undefined);
  assert.equal(detectCreatedPullRequest("echo hello", url), undefined, "a command that never runs gh pr create");
  assert.equal(detectCreatedPullRequest("gh pr create --fill", "a pull request for this branch already exists"), undefined, "no address printed");
  assert.equal(detectCreatedPullRequest("gh pr create --fill", "https://github.com/acme/widgets/issues/9"), undefined);
});
