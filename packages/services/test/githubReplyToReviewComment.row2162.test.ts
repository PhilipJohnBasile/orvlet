// Row 2162 (specs/review-verdicts.md): replyToReviewComment posts one reply into a review thread, once.
// Run: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/githubReplyToReviewComment.row2162.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitHubService } from "../src/git/githubService.js";

const execFileAsync = promisify(execFile);
const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
if [ "$1" = "api" ]; then
  cat > "$FAKE_GH_STDIN"
  if [ -n "$FAKE_GH_FAIL" ]; then echo "HTTP 422" >&2; exit 1; fi
  echo '{"id":4242}'; exit 0
fi
echo "unexpected: $*" >&2; exit 2
`;
const git = (cwd: string, ...args: string[]) => execFileAsync("git", args, { cwd });

async function withFixture(run: (f: { repo: string; env: (extra?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv; log: string; stdin: string }) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-reply-test-")));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  const log = join(base, "gh.log");
  const stdin = join(base, "gh.stdin");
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
    await run({ repo, log, stdin, env: (extra) => ({ ...process.env, PATH: `${bin}:/usr/bin:/bin`, FAKE_GH_LOG: log, FAKE_GH_STDIN: stdin, ...extra }) });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("a reply is posted once into the thread's replies endpoint with only the body", async () => {
  await withFixture(async ({ repo, env, log, stdin }) => {
    const service = createGitHubService({ env: () => env() });
    const result = await service.replyToReviewComment({ workspacePath: repo, number: 7, commentId: 99, body: "  Fixed as asked.  " });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value.id, 4242);
    const posts = (await readFile(log, "utf8")).split("\n").filter((line) => line.startsWith("api"));
    assert.equal(posts.length, 1);
    assert.match(posts[0] ?? "", /--method=POST/);
    assert.match(posts[0] ?? "", /repos\/acme\/widgets\/pulls\/7\/comments\/99\/replies/);
    assert.deepEqual(JSON.parse(await readFile(stdin, "utf8")), { body: "Fixed as asked." });
  });
});

test("an empty reply or a missing comment is refused before any request", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const service = createGitHubService({ env: () => env() });
    assert.equal((await service.replyToReviewComment({ workspacePath: repo, number: 7, commentId: 99, body: "   " })).ok, false);
    assert.equal((await service.replyToReviewComment({ workspacePath: repo, number: 7, commentId: 0, body: "x" })).ok, false);
    assert.equal((await readFile(log, "utf8")).includes("api"), false);
  });
});

test("a failing post reports the failure and does not post a second time", async () => {
  await withFixture(async ({ repo, env, log }) => {
    const service = createGitHubService({ env: () => env({ FAKE_GH_FAIL: "1" }) });
    const result = await service.replyToReviewComment({ workspacePath: repo, number: 7, commentId: 99, body: "x" });
    assert.equal(result.ok, false);
    const posts = (await readFile(log, "utf8")).split("\n").filter((line) => line.startsWith("api"));
    assert.equal(posts.length, 1, "one transport, one POST");
  });
});
