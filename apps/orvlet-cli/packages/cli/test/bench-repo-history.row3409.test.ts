// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `--history-file` conversion for `orvlet bench repo` (#3409): a JSON
// history of past fix commits becomes a golden-task manifest on CPU.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runBenchRepoCli } from "../src/bench-repo-command.js";

async function run(argv: string[], cwd: string) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks: Buffer[] = [];
  stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  const code = await runBenchRepoCli({ argv, stdout, stderr, cwd });
  return { code, out: Buffer.concat(chunks).toString("utf8"), err: stderr.read()?.toString() ?? "" };
}

test("history file converts to a manifest based on commit parents", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-bench-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "history.json"), JSON.stringify([
    { sha: "abcdef0123456789abcdef0123456789abcdef01", parentSha: "1111111111111111111111111111111111111111", subject: "Fix parser crash", changedFiles: ["src/parser.ts"] },
  ]));
  const { code, out } = await run(
    ["--history-file", "history.json", "--repo-name", "example-repo", "--verify-command", "pnpm test", "--output", "manifest.json"],
    dir,
  );
  assert.equal(code, 0);
  assert.match(out, /1 golden task/);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.tasks[0].baseCommit, "1111111111111111111111111111111111111111");
  assert.equal(manifest.tasks[0].verifyCommand, "pnpm test");
  assert.equal(manifest.tasks[0].id, "history-abcdef01");
});

test("history mode without a verify command is a usage error", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-bench-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "history.json"), "[]");
  const { code } = await run(["--history-file", "history.json", "--repo-name", "example-repo", "--output", "manifest.json"], dir);
  assert.equal(code, 2);
});

test("invalid history content fails without writing a manifest", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-bench-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "history.json"), JSON.stringify([{ sha: "nope", parentSha: "1111", subject: "x" }]));
  const { code } = await run(
    ["--history-file", "history.json", "--repo-name", "example-repo", "--verify-command", "pnpm test", "--output", "manifest.json"],
    dir,
  );
  assert.equal(code, 1);
  await assert.rejects(readFile(join(dir, "manifest.json"), "utf8"));
});
