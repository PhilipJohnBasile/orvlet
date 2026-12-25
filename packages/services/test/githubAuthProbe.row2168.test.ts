// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitHubService } from "../src/git/githubService.js";

const run = promisify(execFile);

async function repoWithGh(script: string | null) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-gh-probe-")));
  const repo = join(base, "repo");
  await mkdir(repo);
  await run("git", ["init", "-q", "-b", "main"], { cwd: repo });
  await run("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: repo });
  const ghPath = join(base, "gh");
  if (script !== null) {
    await writeFile(ghPath, script);
    await chmod(ghPath, 0o755);
  }
  return { base, repo, ghCommand: script !== null ? ghPath : join(base, "absent-gh") };
}

test("the sign-in probe distinguishes signed in, signed out, missing and unknown (timeout)", { timeout: 60_000 }, async () => {
  for (const [script, expected] of [
    ["#!/bin/sh\necho 'Logged in to github.com account octo'\nexit 0\n", "signed-in"],
    ["#!/bin/sh\necho 'You are not logged into any GitHub hosts. To log in, run: gh auth login' >&2\nexit 1\n", "signed-out"],
    [null, "missing"],
  ] as const) {
    const { base, repo, ghCommand } = await repoWithGh(script);
    try {
      const github = createGitHubService({ ghCommand });
      const result = await github.probeAuth({ workspacePath: repo });
      assert.equal(result.ok, true);
      assert.equal(result.ok && result.value.state, expected);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }

  // A probe that hangs is reported as unknown after 8 seconds, never as signed out.
  const { base, repo, ghCommand } = await repoWithGh("#!/bin/sh\nsleep 30\n");
  try {
    const started = Date.now();
    const result = await createGitHubService({ ghCommand }).probeAuth({ workspacePath: repo });
    const elapsed = Date.now() - started;
    assert.equal(result.ok && result.value.state, "unknown");
    assert.equal(result.ok && result.value.timeoutSeconds, 8);
    assert.ok(elapsed >= 7_500 && elapsed < 20_000, `waited about 8 s (${elapsed} ms)`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
