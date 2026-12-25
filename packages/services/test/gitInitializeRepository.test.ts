// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { classifyRepositoryFolder, initializeRepository } from "../src/git/gitInitializeRepository.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const run = promisify(execFile);

test("a non-Git folder is classified, initialized with an empty commit and never re-initialized", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-init-")));
  const dir = join(base, "plain");
  try {
    await mkdir(dir);
    await writeFile(join(dir, "notes.txt"), "keep me\n");
    const git = createGitCommandProvider();
    assert.equal(await classifyRepositoryFolder(git, dir), "initable");
    assert.equal(await classifyRepositoryFolder(git, join(base, "nope")), "missing");
    assert.equal(await classifyRepositoryFolder(git, join(dir, "notes.txt")), "notDirectory");
    assert.equal(await classifyRepositoryFolder(git, "relative/path"), "missing");

    const env = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      const result = await initializeRepository(git, { workspacePath: dir });
      assert.equal(result.initialized, true);
      assert.equal(result.committed, true);
    } finally {
      for (const key of Object.keys(env)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
    assert.equal(await classifyRepositoryFolder(git, dir), "repo");
    assert.equal((await run("git", ["log", "--format=%s"], { cwd: dir })).stdout.trim(), "Initial commit");
    // Nothing from the folder was committed or staged.
    assert.equal((await run("git", ["ls-tree", "-r", "HEAD", "--name-only"], { cwd: dir })).stdout.trim(), "");
    assert.match((await run("git", ["status", "--porcelain"], { cwd: dir })).stdout, /\?\? notes\.txt/);

    const again = await initializeRepository(git, { workspacePath: dir });
    assert.equal(again.initialized, false);
    assert.equal(again.classification, "repo");
    const sub = join(dir, "sub");
    await mkdir(sub);
    assert.equal((await initializeRepository(git, { workspacePath: sub })).classification, "repo");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
