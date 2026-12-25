// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubReviewComment } from "@orvlet/shared";
import { loadVerdictRecord, parseAgentVerdicts, repliesReadyToPost, saveVerdictRecord, verdictRequestPrompt } from "../src/git-action-menu/reviewVerdicts.js";

const comment = (id: number): GitHubReviewComment => ({ id, author: "rev", path: "a.ts", line: 1, startLine: null, diffHunk: "", body: `c${id}`, url: "", createdAt: "" });
const comments = [comment(11), comment(12), comment(13)];

test("the agent's answer lines become verdicts and replies; unknown ids and prose are ignored", () => {
  const record = parseAgentVerdicts(
    ["I fixed the first two.", "#11 apply: Done in the next commit.", "12 push back - The cache is needed, see the benchmark.", "#13 Clarify: Do you mean the old API?", "#99 apply: not a thread of this PR"].join("\n"),
    comments,
  );
  assert.deepEqual(record, {
    "11": { verdict: "apply", reply: "Done in the next commit." },
    "12": { verdict: "push-back", reply: "The cache is needed, see the benchmark." },
    "13": { verdict: "clarify", reply: "Do you mean the old API?" },
  });
});

test("posting needs a verdict and a reply for every unposted thread", () => {
  const record = parseAgentVerdicts("#11 apply: ok\n#12 clarify: why?", comments);
  assert.deepEqual(repliesReadyToPost(comments, record), { ok: false, missing: [13] });
  record["13"] = { verdict: "apply", reply: "yes" };
  const ready = repliesReadyToPost(comments, record);
  assert.equal(ready.ok, true);
  assert.deepEqual(ready.ok && ready.pending.map((c) => c.id), [11, 12, 13]);
  record["11"]!.postedAt = "t";
  assert.deepEqual(repliesReadyToPost(comments, record).ok && (repliesReadyToPost(comments, record) as { pending: GitHubReviewComment[] }).pending.map((c) => c.id), [12, 13], "posted replies are not posted again");
});

test("the prompt names every comment and forbids posting", () => {
  const prompt = verdictRequestPrompt(comments);
  assert.match(prompt, /#11, #12, #13/u);
  assert.match(prompt, /apply\|push back\|clarify/u);
  assert.match(prompt, /Do not post anything yourself/u);
});

test("the record persists per pull request and tolerates bad storage", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  saveVerdictRecord(storage, "proj", 7, { "11": { verdict: "apply", reply: "ok", postedAt: "t" } });
  assert.deepEqual(loadVerdictRecord(storage, "proj", 7), { "11": { verdict: "apply", reply: "ok", postedAt: "t" } });
  assert.deepEqual(loadVerdictRecord(storage, "proj", 8), {});
  store.set("orvlet.review-verdicts:proj:9", '{"1":{"verdict":"nope","reply":5}}');
  assert.deepEqual(loadVerdictRecord(storage, "proj", 9), { "1": { verdict: null, reply: "" } });
  assert.deepEqual(loadVerdictRecord(null, "proj", 7), {});
});
