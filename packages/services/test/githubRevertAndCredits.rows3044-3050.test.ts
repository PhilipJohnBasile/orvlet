// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/githubRevertAndCredits.rows3044-3050.test.ts
// Row 3044 (open a revert pull request) and row 3050 (remove agent credits when merging), through a fake `gh`.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitHubService } from "../src/git/githubService.js";

const execFileAsync = promisify(execFile);
const SHA = "a".repeat(40);
const COMMITS = JSON.stringify([
  { commit: { message: "Add login form\n\nWire the form.\n\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>\nCo-authored-by: Ada <ada@example.com>" } },
  { commit: { message: "Fix typo\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)" } },
]);
// $1=api graphql -f query=...; the script answers by the query text. FAKE_GH_QUEUE=1 makes a merge queue exist.
const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then
  case "$*" in
    *revertPullRequest*) if [ -n "$FAKE_GH_REVERT_FAIL" ]; then echo "GraphQL: Could not revert" >&2; exit 1; fi
      echo '{"data":{"revertPullRequest":{"revertPullRequest":{"number":88,"url":"https://github.com/acme/widgets/pull/88","title":"Revert \\"Add login\\""}}}}'; exit 0;;
    *mergeQueue*) if [ -n "$FAKE_GH_QUEUE" ]; then echo '{"data":{"repository":{"mergeQueue":{"id":"MQ"}}}}'; else echo '{"data":{"repository":{"mergeQueue":null}}}'; fi; exit 0;;
    *baseRefName*) echo '{"data":{"repository":{"pullRequest":{"baseRefName":"main","headRefName":"feat/login","title":"Add login"}}}}'; exit 0;;
    *"merged title"*) if [ -n "$FAKE_GH_OPEN" ]; then echo '{"data":{"repository":{"pullRequest":{"id":"PR_1","merged":false,"title":"Add login"}}}}'; else echo '{"data":{"repository":{"pullRequest":{"id":"PR_1","merged":true,"title":"Add login"}}}}'; fi; exit 0;;
  esac
fi
if [ "$1" = "api" ]; then printf '%s\\n' '${COMMITS.replace(/'/gu, "'\\''")}'; exit 0; fi
if [ "$1" = "pr" ] && [ "$2" = "merge" ]; then exit 0; fi
echo "unexpected: $*" >&2; exit 2
`;
const git = (cwd: string, ...args: string[]) => execFileAsync("git", args, { cwd });

async function withFixture(run: (f: { repo: string; env: (extra?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv; log: string }) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-revert-credits-")));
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
    await run({ repo, log, env: (extra) => ({ ...process.env, PATH: `${bin}:/usr/bin:/bin`, FAKE_GH_LOG: log, ...extra }) });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const lines = async (log: string) => (await readFile(log, "utf8")).split("\n").filter(Boolean);

test("row 3044: a merged pull request is reverted with one mutation and the new pull request is returned", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const result = await createGitHubService({ env: () => env() }).revertPullRequest({ workspacePath: repo, number: 7 });
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.value, { number: 88, url: "https://github.com/acme/widgets/pull/88", title: 'Revert "Add login"' });
    assert.equal((await lines(log)).filter((line) => line.includes("revertPullRequest(")).length, 1);
  });
});

test("row 3044: an open pull request is refused before the mutation, and a forge error is shown once without a retry", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const open = await createGitHubService({ env: () => env({ FAKE_GH_OPEN: "1" }) }).revertPullRequest({ workspacePath: repo, number: 7 });
    assert.equal(open.ok, false);
    if (!open.ok) assert.match(open.error.message, /not merged/u);
    assert.equal((await lines(log)).some((line) => line.includes("revertPullRequest(")), false);
    const failed = await createGitHubService({ env: () => env({ FAKE_GH_REVERT_FAIL: "1" }) }).revertPullRequest({ workspacePath: repo, number: 7 });
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.match(failed.error.message, /Could not revert/u);
    assert.equal((await lines(log)).filter((line) => line.includes("revertPullRequest(")).length, 1);
  });
});

test("row 3050: a squash with credits removes only agent lines from the message it sends", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const github = createGitHubService({ env: () => env() });
    const preview = await github.previewMergeMessage({ workspacePath: repo, number: 7, method: "squash" });
    assert.equal(preview.ok, true, JSON.stringify(preview));
    if (preview.ok) {
      assert.equal(preview.value.applies, true);
      assert.equal(preview.value.subject, "Add login (#7)");
      assert.deepEqual(preview.value.removed, ["Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>", "🤖 Generated with [Claude Code](https://claude.com/claude-code)"]);
      assert.match(preview.value.body, /Co-authored-by: Ada <ada@example\.com>/u);
    }
    const merged = await github.mergePullRequest({ workspacePath: repo, number: 7, method: "squash", headSha: SHA, removeAgentCredits: true });
    assert.equal(merged.ok, true);
    const whole = await readFile(log, "utf8");
    const mergeLine = whole.slice(whole.indexOf("pr merge"));
    assert.match(mergeLine, /--subject=Add login \(#7\)/u);
    assert.doesNotMatch(mergeLine, /anthropic|Claude Code/u);
    assert.match(mergeLine, /ada@example\.com/u);
  });
});

test("row 3050: off, rebase and a merge queue leave GitHub's own message alone", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const github = createGitHubService({ env: () => env() });
    await github.mergePullRequest({ workspacePath: repo, number: 7, method: "squash", headSha: SHA });
    await github.mergePullRequest({ workspacePath: repo, number: 7, method: "rebase", headSha: SHA, removeAgentCredits: true });
    const queued = createGitHubService({ env: () => env({ FAKE_GH_QUEUE: "1" }) });
    const preview = await queued.previewMergeMessage({ workspacePath: repo, number: 7, method: "squash" });
    assert.equal(preview.ok && preview.value.applies, false);
    await queued.mergePullRequest({ workspacePath: repo, number: 7, method: "squash", headSha: SHA, removeAgentCredits: true });
    for (const line of (await lines(log)).filter((entry) => entry.startsWith("pr merge"))) assert.doesNotMatch(line, /--subject|--body/u);
    assert.equal((await lines(log)).filter((entry) => entry.startsWith("pr merge")).length, 3);
  });
});
