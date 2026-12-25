// Row 3184 (specs/github.md): labels, reactions, thread resolve, description checkboxes, close-many, workflow approval.
// Run: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/githubPullRequestEngagement.row3184.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { findDescriptionCheckboxes, setDescriptionCheckbox } from "@orvlet/shared";
import { createGitHubService } from "../src/git/githubService.js";

const execFileAsync = promisify(execFile);
// Fake gh: logs "args|stdin", answers by endpoint, fails when the log line matches $FAKE_GH_FAIL.
const FAKE_GH = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
if [ "$1" = "api" ]; then
  if [ "$FAKE_GH_HAS_STDIN" = "1" ] || echo "$*" | grep -q -- "--input"; then IN=$(cat); else IN=""; fi
  printf '%s|%s\\n' "$*" "$IN" >> "$FAKE_GH_LOG"
  if [ -n "$FAKE_GH_FAIL" ] && echo "$*" | grep -q -- "$FAKE_GH_FAIL"; then echo "HTTP 403 Forbidden" >&2; exit 1; fi
  case "$*" in
    *"/labels?per_page"*) echo '[{"name":"bug","color":"d73a4a","description":"Broken"},{"name":"docs","color":"0075ca","description":""},{"name":"debug-info","color":"fff","description":""}]';;
    *"issues/7/labels/bug"*) echo '[{"name":"docs"}]';;
    *"issues/7/labels"*) echo '[{"name":"docs"},{"name":"bug"}]';;
    *"/reactions"*) echo '{"id":1,"content":"+1"}';;
    *"graphql"*)
      if echo "$*$IN" | grep -q "PullRequestReviewThread"; then
        if echo "$*$IN" | grep -q "PRRT_OTHER_PR"; then
          echo '{"data":{"node":{"id":"PRRT_OTHER_PR","pullRequest":{"number":99,"repository":{"nameWithOwner":"acme/widgets"}}}}}'
        elif echo "$*$IN" | grep -q "PRRT_OTHER_REPO"; then
          echo '{"data":{"node":{"id":"PRRT_OTHER_REPO","pullRequest":{"number":7,"repository":{"nameWithOwner":"other/repo"}}}}}'
        else
          echo '{"data":{"node":{"id":"PRRT_kwDOABC123","pullRequest":{"number":7,"repository":{"nameWithOwner":"acme/widgets"}}}}}'
        fi
      else
        echo '{"data":{"resolveReviewThread":{"thread":{"id":"T","isResolved":true}}}}'
      fi
      ;;
    *"actions/runs?status"*) echo '{"workflow_runs":[{"id":555,"name":"CI","actor":{"login":"forker"},"head_sha":"abc","html_url":"https://github.com/acme/widgets/actions/runs/555"}]}';;
    *"actions/runs/555/approve"*) echo '{}';;
    *"--method=GET"*"pulls/7"*) printf '%s\\n' "$FAKE_GH_PR";;
    *"pulls/"*) echo '{}';;
    *) echo '{}';;
  esac
  exit 0
fi
echo "unexpected: $*" >&2; exit 2
`;
const git = (cwd: string, ...args: string[]) => execFileAsync("git", args, { cwd });

async function withFixture(run: (f: { repo: string; env: (extra?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv; log: () => Promise<string[]> }) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-engage-test-")));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  const log = join(base, "gh.log");
  try {
    await mkdir(repo);
    await mkdir(bin);
    await writeFile(join(bin, "gh"), FAKE_GH);
    await chmod(join(bin, "gh"), 0o755);
    await writeFile(log, "");
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await git(repo, "commit", "-q", "--allow-empty", "-m", "initial");
    await git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");
    await run({
      repo,
      log: async () => (await readFile(log, "utf8")).split("\n").filter((line) => line.startsWith("api")),
      env: (extra) => ({ ...process.env, PATH: `${bin}:/usr/bin:/bin`, FAKE_GH_LOG: log, ...extra }),
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("checkbox helpers find task items outside code fences and flip one", () => {
  const body = "- [ ] one\n```\n- [ ] fenced\n```\n* [x] two\n1. [ ] three";
  const items = findDescriptionCheckboxes(body);
  assert.deepEqual(items.map((i) => [i.text, i.checked]), [["one", false], ["two", true], ["three", false]]);
  assert.equal(setDescriptionCheckbox(body, 0, true), "- [x] one\n```\n- [ ] fenced\n```\n* [x] two\n1. [ ] three");
  assert.equal(setDescriptionCheckbox(body, 1, false), "- [ ] one\n```\n- [ ] fenced\n```\n* [ ] two\n1. [ ] three");
  assert.equal(setDescriptionCheckbox(body, 3, true), null);
});

test("label search filters candidates; add and remove go to the labels endpoints", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const service = createGitHubService({ env: () => env() });
    const found = await service.searchLabels({ workspacePath: repo, query: "BUG" });
    assert.equal(found.ok, true);
    if (found.ok) assert.deepEqual(found.value.map((l) => l.name), ["bug", "debug-info"]);
    const added = await service.setPullRequestLabel({ workspacePath: repo, number: 7, label: "bug", present: true });
    assert.equal(added.ok && added.value.labels.join(","), "docs,bug");
    const removed = await service.setPullRequestLabel({ workspacePath: repo, number: 7, label: "bug", present: false });
    assert.equal(removed.ok && removed.value.labels.join(","), "docs");
    const lines = await log();
    assert.ok(lines.some((l) => /--method=POST.*issues\/7\/labels --input -\|\{"labels":\["bug"\]\}/.test(l)));
    assert.ok(lines.some((l) => /--method=DELETE.*issues\/7\/labels\/bug/.test(l)));
  });
});

test("a refused label write surfaces the host's error", async () => {
  await withFixture(async ({ repo, env }) => {
    const service = createGitHubService({ env: () => env({ FAKE_GH_FAIL: "issues/7/labels" }) });
    const result = await service.setPullRequestLabel({ workspacePath: repo, number: 7, label: "bug", present: true });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error.message, /403|Forbidden|refused|permission/i);
  });
});

test("reaction, thread resolve and thread reopen reach GitHub; bad input is refused first", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const service = createGitHubService({ env: () => env() });
    const reacted = await service.reactToReviewComment({ workspacePath: repo, number: 7, commentId: 99, content: "+1" });
    assert.equal(reacted.ok, true);
    const bad = await service.reactToReviewComment({ workspacePath: repo, number: 7, commentId: 99, content: "poop" as never });
    assert.equal(bad.ok, false);
    const resolved = await service.setReviewThreadResolved({ workspacePath: repo, number: 7, threadId: "PRRT_kwDOABC123", resolved: true });
    assert.equal(resolved.ok, true);
    const reopened = await service.setReviewThreadResolved({ workspacePath: repo, number: 7, threadId: "PRRT_kwDOABC123", resolved: false });
    assert.equal(reopened.ok, true);
    const noThread = await service.setReviewThreadResolved({ workspacePath: repo, number: 7, threadId: "x y", resolved: true });
    assert.equal(noThread.ok, false);
    // Cross-PR and cross-repository thread IDs must be refused before running the resolve mutation (#3290).
    const otherPr = await service.setReviewThreadResolved({ workspacePath: repo, number: 7, threadId: "PRRT_OTHER_PR", resolved: true });
    assert.equal(otherPr.ok, false);
    if (!otherPr.ok) assert.match(otherPr.error.message, /does not belong to this pull request/i);
    const otherRepo = await service.setReviewThreadResolved({ workspacePath: repo, number: 7, threadId: "PRRT_OTHER_REPO", resolved: true });
    assert.equal(otherRepo.ok, false);
    if (!otherRepo.ok) assert.match(otherRepo.error.message, /does not belong to this pull request/i);
    const lines = await log();
    assert.ok(lines.some((l) => /pulls\/comments\/99\/reactions --input -\|\{"content":"\+1"\}/.test(l)));
    assert.ok(lines.some((l) => /resolveReviewThread/.test(l)));
    assert.ok(lines.some((l) => /unresolveReviewThread/.test(l)));
    assert.equal(lines.filter((l) => /resolveReviewThread/.test(l) && /PRRT_OTHER_/.test(l)).length, 0);
    assert.equal(lines.filter((l) => /reactions/.test(l)).length, 1);
  });
});

test("ticking a checkbox patches only that box, and refuses when the description changed", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const body = "Tasks\n- [ ] one\n- [x] two";
    const service = createGitHubService({ env: () => env({ FAKE_GH_PR: JSON.stringify({ body }) }) });
    const ok = await service.toggleDescriptionCheckbox({ workspacePath: repo, number: 7, index: 0, checked: true, expectedBody: body });
    assert.equal(ok.ok && ok.value.body, "Tasks\n- [x] one\n- [x] two");
    const patches = (await log()).filter((l) => /--method=PATCH/.test(l));
    assert.equal(patches.length, 1);
    assert.deepEqual(JSON.parse(patches[0]!.split("|")[1]!), { body: "Tasks\n- [x] one\n- [x] two" });
    const stale = await service.toggleDescriptionCheckbox({ workspacePath: repo, number: 7, index: 0, checked: true, expectedBody: "older" });
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.match(stale.error.message, /changed on GitHub/);
    const missing = await service.toggleDescriptionCheckbox({ workspacePath: repo, number: 7, index: 5, checked: true, expectedBody: body });
    assert.equal(missing.ok, false);
    assert.equal((await log()).filter((l) => /--method=PATCH/.test(l)).length, 1);
  });
});

test("close-many reports each outcome with the host's error and keeps going", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const service = createGitHubService({ env: () => env({ FAKE_GH_FAIL: "pulls/9" }) });
    const result = await service.closePullRequests({ workspacePath: repo, numbers: [8, 9, 10, 8] });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.value.map((o) => [o.number, o.ok]), [[8, true], [9, false], [10, true]]);
      assert.match(result.value[1]?.error ?? "", /\S/);
    }
    assert.equal((await log()).filter((l) => /\{"state":"closed"\}/.test(l)).length, 3);
    const none = await service.closePullRequests({ workspacePath: repo, numbers: [] });
    assert.equal(none.ok, false);
  });
});

test("waiting fork workflow runs are listed for the head and approved once on request", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const service = createGitHubService({ env: () => env({ FAKE_GH_PR: JSON.stringify({ head: { sha: "abc" } }) }) });
    const waiting = await service.listWaitingWorkflowRuns({ workspacePath: repo, number: 7 });
    assert.equal(waiting.ok, true);
    if (waiting.ok) assert.deepEqual(waiting.value.map((r) => [r.id, r.name, r.actor]), [[555, "CI", "forker"]]);
    assert.equal((await log()).filter((l) => /approve/.test(l)).length, 0);
    const approved = await service.approveWorkflowRun({ workspacePath: repo, runId: 555 });
    assert.equal(approved.ok, true);
    assert.equal((await log()).filter((l) => /--method=POST.*actions\/runs\/555\/approve/.test(l)).length, 1);
  });
});
