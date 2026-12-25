// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// History-to-task conversion for `orvlet bench repo` (#3409): a past fix
// commit becomes a golden task based on its parent, with no diff leakage.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRepoBenchManifestFromHistory,
  buildRepoBenchTaskFromCommit,
  parseRepoBenchHistory,
} from "../src/cli-and-ops/repo-bench-history.js";
import { validateRepoBenchManifest } from "../src/cli-and-ops/repo-bench-harness.js";

const commit = {
  sha: "abcdef0123456789abcdef0123456789abcdef01",
  parentSha: "1111111111111111111111111111111111111111",
  subject: "Fix parser crash on empty input",
  body: "The tokenizer returned no tokens for empty input.",
  changedFiles: ["src/parser.ts", "test/parser.test.ts"],
};

test("history commit becomes a task based on its parent, prompt without a diff", () => {
  const task = buildRepoBenchTaskFromCommit(commit, { verifyCommand: "pnpm test parser" });
  assert.equal(task.baseCommit, commit.parentSha);
  assert.equal(task.id, "history-abcdef01");
  assert.equal(task.title, commit.subject);
  assert.equal(task.verifyCommand, "pnpm test parser");
  assert.match(task.prompt, /Fix parser crash on empty input/);
  assert.match(task.prompt, /tokenizer returned no tokens/);
  assert.match(task.prompt, /- src\/parser\.ts/);
  assert.equal(task.timeoutMs, 120_000);
  assert.equal(task.weight, 1);
  assert.deepEqual(task.assertionPatterns, []);
});

test("explicit id, prompt and scoring options override the derived defaults", () => {
  const task = buildRepoBenchTaskFromCommit(commit, {
    verifyCommand: "npm test",
    assertionPatterns: ["PASS"],
    timeoutMs: 5_000,
    weight: 2,
    id: "parser-empty",
    prompt: "Reproduce the empty-input crash.",
  });
  assert.equal(task.id, "parser-empty");
  assert.equal(task.prompt, "Reproduce the empty-input crash.");
  assert.equal(task.timeoutMs, 5_000);
  assert.equal(task.weight, 2);
  assert.deepEqual(task.assertionPatterns, ["PASS"]);
});

test("history input is runtime-validated: bad shas, empty subjects, self-parents and duplicates fail", () => {
  assert.throws(() => buildRepoBenchTaskFromCommit({ ...commit, sha: "not-a-sha" }, { verifyCommand: "true" }));
  assert.throws(() => buildRepoBenchTaskFromCommit({ ...commit, subject: "  " }, { verifyCommand: "true" }));
  assert.throws(() => buildRepoBenchTaskFromCommit({ ...commit, parentSha: commit.sha }, { verifyCommand: "true" }));
  assert.throws(() => buildRepoBenchTaskFromCommit(commit, { verifyCommand: "  " }));
  assert.throws(() => parseRepoBenchHistory([commit, commit]), /Duplicate commit/);
  assert.throws(() => parseRepoBenchHistory([]));
});

test("history converts to a manifest that passes the existing manifest validator", () => {
  const manifest = buildRepoBenchManifestFromHistory([commit, { ...commit, sha: "9999999999999999999999999999999999999999" }], {
    repoName: "example-repo",
    verifyCommand: "pnpm test",
    baseRef: "main",
  });
  assert.equal(manifest.version, 1);
  assert.equal(manifest.repoName, "example-repo");
  assert.equal(manifest.baseRef, "main");
  assert.equal(manifest.tasks.length, 2);
  assert.equal(new Set(manifest.tasks.map((task) => task.id)).size, 2);
  assert.doesNotThrow(() => validateRepoBenchManifest(JSON.parse(JSON.stringify(manifest))));
});
