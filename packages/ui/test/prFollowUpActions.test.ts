// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { createGitStatusCache, GIT_STATUS_CACHE_SIZE } from "../src/git-action-menu/gitStatusCache.js";
import { allowedMergeMethods, defaultMergeMethod, loadMergePrefs, saveMergePrefs } from "../src/git-action-menu/mergePrefs.js";
import { derivePullRequestFollowUps, integratePrompt, syncCommand } from "../src/git-action-menu/pullRequestFollowUps.js";

const open = { state: "open", isDraft: false } as const;

test("follow-up actions: push count, ready, reopen, delete remote, diverged state", () => {
  const ids = (facts: Parameters<typeof derivePullRequestFollowUps>[0]) => derivePullRequestFollowUps(facts).map((a) => a.id);
  assert.deepEqual(derivePullRequestFollowUps({ pullRequest: open, ahead: 2, behind: 0, published: true, onBase: false }).map((a) => a.label), ["Push updates (2)"]);
  assert.deepEqual(ids({ pullRequest: { state: "open", isDraft: true }, ahead: 0, behind: 0, published: true, onBase: false }), ["ready"]);
  assert.deepEqual(ids({ pullRequest: { state: "closed", isDraft: false }, published: true, onBase: false }), ["reopen", "deleteRemote"]);
  assert.deepEqual(ids({ pullRequest: { state: "merged", isDraft: false }, published: true, onBase: false }), ["deleteRemote"]);
  assert.deepEqual(ids({ pullRequest: { state: "merged", isDraft: false }, published: false, onBase: false }), []);
  // Diverged: never a push, only the sync entry.
  assert.deepEqual(ids({ pullRequest: open, ahead: 1, behind: 3, published: true, onBase: false }), ["sync"]);
  assert.deepEqual(ids({ pullRequest: open, ahead: 1, behind: 0, published: null, onBase: false }), []);
  assert.deepEqual(ids({ pullRequest: open, ahead: 1, behind: 0, published: true, onBase: true }), []);
  assert.deepEqual(ids({ pullRequest: null, published: true, onBase: false }), []);
});

test("sync command only for shell-inert branches and never force-pushes", () => {
  assert.equal(syncCommand("feature/x-1"), "git pull --rebase origin feature/x-1");
  assert.equal(syncCommand("a; rm -rf /"), null);
  assert.equal(syncCommand("-bad"), null);
  assert.equal(syncCommand("a..b"), null);
  const prompt = integratePrompt("feature/x", 1, 3);
  assert.match(prompt, /3 commits this checkout doesn't/u);
  assert.match(prompt, /1 commit it doesn't/u);
  assert.match(prompt, /without force-pushing/u);
});

test("merge methods: repository-allowed only, remembered choice, fallback order", () => {
  assert.deepEqual(allowedMergeMethods(["rebase", "squash"]), ["squash", "rebase"]);
  assert.deepEqual(allowedMergeMethods(undefined), ["squash", "merge", "rebase"]);
  assert.deepEqual(allowedMergeMethods([]), ["squash", "merge", "rebase"]);
  assert.equal(defaultMergeMethod(["squash", "rebase"], "rebase"), "rebase");
  assert.equal(defaultMergeMethod(["squash", "rebase"], "merge"), "squash");
  assert.equal(defaultMergeMethod(["merge", "rebase"]), "merge");

  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  assert.deepEqual(loadMergePrefs(storage, "p1"), {});
  saveMergePrefs(storage, "p1", { method: "rebase", deleteBranch: true });
  assert.deepEqual(loadMergePrefs(storage, "p1"), { method: "rebase", deleteBranch: true });
  assert.deepEqual(loadMergePrefs(storage, "p2"), {});
  store.set("orvlet.merge-pr:p3", '{"method":"octopus","deleteBranch":"yes"}');
  assert.deepEqual(loadMergePrefs(storage, "p3"), {});
  assert.deepEqual(loadMergePrefs(null, "p1"), {});
  assert.doesNotThrow(() => saveMergePrefs({ getItem: () => null, setItem: () => { throw new Error("blocked"); } }, "p", { method: "merge", deleteBranch: false }));
});

test("status cache: peek after read, 32-entry bound, newest request wins, vanished commit drops the entry", async () => {
  const cache = createGitStatusCache<string>();
  assert.equal(cache.peek("w", "all", "main"), null);
  await cache.read("w", "all", "main", async () => "first");
  assert.equal(cache.peek("w", "all", "main"), "first");

  for (let i = 0; i < GIT_STATUS_CACHE_SIZE + 5; i += 1) await cache.read("w", `s${i}`, "main", async () => String(i));
  assert.equal(cache.size, GIT_STATUS_CACHE_SIZE);
  assert.equal(cache.peek("w", "all", "main"), null, "oldest entry evicted");
  assert.equal(cache.peek("w", `s${GIT_STATUS_CACHE_SIZE + 4}`, "main"), String(GIT_STATUS_CACHE_SIZE + 4));

  // A slow older request must not overwrite a newer answer.
  let releaseOld!: () => void;
  const old = cache.read("w2", "all", "main", () => new Promise<string>((resolve) => { releaseOld = () => resolve("old"); }));
  await cache.read("w2", "all", "main", async () => "new");
  releaseOld();
  await old;
  assert.equal(cache.peek("w2", "all", "main"), "new");

  await assert.rejects(cache.read("w2", "all", "main", async () => { throw new Error("UNKNOWN_COMMIT"); }, (e) => (e as Error).message === "UNKNOWN_COMMIT"));
  assert.equal(cache.peek("w2", "all", "main"), null);

  await cache.read("gone", "all", "main", async () => "x");
  cache.forgetWorkspace("gone");
  assert.equal(cache.peek("gone", "all", "main"), null);
});
