// Run with: pnpm exec tsx --test packages/services/test/githubReadCache.row3211.test.ts
// Row 3211 (specs/pull-request-breakdown.md): the snapshot cache serves a repeated list without spawning anything,
// forgets on any write, expires, and never keeps a failure.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { GitHubReadCache } from "../src/git/githubReadCache.ts";
import { createGitHubService } from "../src/git/githubService.ts";

test("a fresh read is served from the snapshot as a copy; a failure and an expired entry are read again", async () => {
  let now = 1_000;
  const cache = new GitHubReadCache(10_000, () => now);
  let reads = 0;
  const read = async () => {
    reads += 1;
    return { ok: true as const, value: { list: [reads] } };
  };
  const first = await cache.read("k", read);
  assert.deepEqual(first, { ok: true, value: { list: [1] } });
  if (first.ok) first.value.list.push(99);
  assert.deepEqual(await cache.read("k", read), { ok: true, value: { list: [1] } }, "served from cache, unchanged by the caller");
  assert.equal(reads, 1);
  now += 10_001;
  assert.deepEqual(await cache.read("k", read), { ok: true, value: { list: [2] } }, "expired");
  const failing = new GitHubReadCache(10_000, () => now);
  let tries = 0;
  const fail = async () => ({ ok: false as const, error: { code: "network" as const, message: `try ${++tries}` } });
  await failing.read("k", fail);
  await failing.read("k", fail);
  assert.equal(tries, 2, "a failure is never kept");
  cache.clear();
  await cache.read("k", read);
  assert.equal(reads, 3);
});

test("the service lists once for repeated lists, forgets the snapshot when a write goes through, and can run uncached", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-github-cache-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const log = join(base, "gh.log");
  const gh = join(base, "gh");
  await mkdir(repo);
  await writeFile(log, "");
  // A stand-in `gh`: every call is logged; `pr list` answers an empty list, `pr edit` succeeds.
  await writeFile(gh, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nif [ "$1" = "--version" ]; then echo "gh version 2.99.0"; exit 0; fi\nif [ "$1 $2" = "pr list" ]; then echo '[]'; exit 0; fi\nif [ "$1 $2" = "pr edit" ]; then exit 0; fi\nexit 2\n`, { mode: 0o755 });
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.name", "T"], ["config", "user.email", "t@example.invalid"], ["config", "commit.gpgsign", "false"], ["commit", "-q", "--allow-empty", "-m", "i"], ["remote", "add", "origin", "git@github.com:acme/widgets.git"]]) {
    await execFileAsync("git", args, { cwd: repo });
  }
  const listCalls = async () => (await readFile(log, "utf8")).split("\n").filter((line) => line.startsWith("pr list")).length;
  const cache = new GitHubReadCache();
  const service = createGitHubService({ readCache: cache, ghCommand: gh, env: () => ({ PATH: process.env.PATH ?? "", HOME: base }) });
  assert.equal((await service.listPullRequests({ workspacePath: repo })).ok, true);
  assert.equal((await service.listPullRequests({ workspacePath: repo })).ok, true);
  assert.equal(await listCalls(), 1, "the second list came from the snapshot: gh ran once");
  assert.equal(cache.hits, 1);
  assert.equal((await service.requestPullRequestReviewers({ workspacePath: repo, number: 7, reviewers: ["octo"] })).ok, true);
  assert.equal((await service.listPullRequests({ workspacePath: repo })).ok, true);
  assert.equal(await listCalls(), 2, "a write forgot the snapshot, so the next list read again");
  const uncached = createGitHubService({ readCache: false, ghCommand: gh, env: () => ({ PATH: process.env.PATH ?? "", HOME: base }) });
  await uncached.listPullRequests({ workspacePath: repo });
  await uncached.listPullRequests({ workspacePath: repo });
  assert.equal(await listCalls(), 4, "without the cache every list reads gh");
});
