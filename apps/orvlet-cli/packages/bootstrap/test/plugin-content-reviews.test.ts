import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, access, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retainPluginContentReview, consumePluginContentReview } from "../src/plugin-content-reviews.ts";
async function prepared(t: test.TestContext, complete = true) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-review-ticket-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, stateDigest: "state", metadataDigest: "metadata", plugins: [{ id: "fixture@local", path: root, scan: { digest: "a".repeat(64), complete, files: [], findings: [], issues: [] } }] };
}
test("tickets bind workspace/action/target and only one concurrent acceptance can consume them", async (t) => {
  const staged = await prepared(t); const report = await retainPluginContentReview("remote:a:/same:install:fixture", staged);
  await assert.rejects(consumePluginContentReview(report.reviewId, "remote:b:/same:install:fixture"), /does not match/u);
  await assert.rejects(consumePluginContentReview(report.reviewId, "remote:a:/same:update:fixture"), /does not match/u);
  const results = await Promise.allSettled([consumePluginContentReview(report.reviewId, "remote:a:/same:install:fixture"), consumePluginContentReview(report.reviewId, "remote:a:/same:install:fixture")]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
});
test("incomplete and expired tickets are refused and only their temporary staging is removed", async (t) => {
  const blocked = await prepared(t, false); const report = await retainPluginContentReview("blocked", blocked);
  await assert.rejects(consumePluginContentReview(report.reviewId, "blocked"), /incomplete/u);
  await assert.rejects(access(blocked.root));
  const old = await prepared(t); const oldReport = await retainPluginContentReview("old", old);
  const original = Date.now;
  try { Date.now = () => oldReport.expiresAt + 1; await assert.rejects(consumePluginContentReview(oldReport.reviewId, "old"), /expired/u); }
  finally { Date.now = original; }
  await assert.rejects(access(old.root));
});
test("at most four retained reviews survive; eviction cannot install or touch another staging root", async (t) => {
  const roots = []; const reports = [];
  for (let index = 0; index < 5; index++) { const value = await prepared(t); roots.push(value.root); reports.push(await retainPluginContentReview(`target-${index}`, value)); }
  await assert.rejects(access(roots[0]!));
  await assert.rejects(consumePluginContentReview(reports[0]!.reviewId, "target-0"), /does not match/u);
  for (let index = 1; index < 5; index++) { await access(roots[index]!); await consumePluginContentReview(reports[index]!.reviewId, `target-${index}`); }
});

test("concurrent previews evict before asynchronous cleanup and retain only four tickets", async (t) => {
  // Fill the owner first so every concurrent admission has staging to remove.
  const initial = await Promise.all(Array.from({ length: 4 }, () => prepared(t)));
  await Promise.all(initial.map((value, index) => retainPluginContentReview(`initial-${index}`, value)));
  const next = await Promise.all(Array.from({ length: 8 }, () => prepared(t)));
  const reports = await Promise.all(next.map((value, index) => retainPluginContentReview(`next-${index}`, value)));
  for (const value of [...initial, ...next.slice(0, 4)]) await assert.rejects(access(value.root));
  for (const value of next.slice(4)) await access(value.root);
  const consumed = await Promise.allSettled(reports.map((report, index) =>
    consumePluginContentReview(report.reviewId, `next-${index}`)));
  assert.equal(consumed.filter((result) => result.status === "fulfilled").length, 4);
  for (const report of reports) {
    await assert.rejects(consumePluginContentReview(report.reviewId, "other-workspace"), /does not match/u);
  }
});
