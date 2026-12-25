import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  consumeSettingsSyncContentReview,
  discardSettingsSyncContentReview,
  retainSettingsSyncContentReview,
} from "../src/settings-sync/skillContentReviews.js";

async function prepared(t: test.TestContext, index: number) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-skill-review-ticket-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    binding: `workspace-${index}:copy:skill`, root, content: [],
    scans: [{ id: `skill-${index}`, scan: {
      digest: "a".repeat(64), complete: true, files: [], findings: [], issues: [],
    } }],
  };
}

test("concurrent standalone skill previews retain at most four one-use workspace-bound tickets", async (t) => {
  const inputs = await Promise.all(Array.from({ length: 8 }, (_, index) => prepared(t, index)));
  const reports = await Promise.all(inputs.map((input) => retainSettingsSyncContentReview(input)));
  for (const input of inputs.slice(0, 4)) await assert.rejects(access(input.root));
  for (const input of inputs.slice(4)) await access(input.root);
  for (let index = 4; index < 8; index++) {
    const report = reports[index]!;
    await assert.rejects(consumeSettingsSyncContentReview(report.reviewId, "different-workspace:copy:skill"), /does not match/u);
  }
  const results = await Promise.allSettled(reports.map((report, index) =>
    consumeSettingsSyncContentReview(report.reviewId, inputs[index]!.binding)));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 4);
  for (let index = 0; index < 8; index++) {
    await assert.rejects(consumeSettingsSyncContentReview(reports[index]!.reviewId, inputs[index]!.binding), /does not match/u);
  }
});

test("discard races cannot consume an evicted skill review or delete a different workspace's staging", async (t) => {
  const inputs = await Promise.all(Array.from({ length: 8 }, (_, index) => prepared(t, index)));
  const reports = await Promise.all(inputs.map((input) => retainSettingsSyncContentReview(input)));
  await discardSettingsSyncContentReview(reports[7]!.reviewId, "different-workspace");
  await access(inputs[7]!.root);
  await Promise.all(reports.map((report, index) => discardSettingsSyncContentReview(report.reviewId, inputs[index]!.binding)));
  for (const input of inputs) await assert.rejects(access(input.root));
});

test("accepting the oldest of four reviews does not evict it to reserve an unused slot", async (t) => {
  const inputs = await Promise.all(Array.from({ length: 4 }, (_, index) => prepared(t, index)));
  const reports = [];
  for (const input of inputs) reports.push(await retainSettingsSyncContentReview(input));
  for (let index = 0; index < 4; index++) {
    const retained = await consumeSettingsSyncContentReview(reports[index]!.reviewId, inputs[index]!.binding);
    assert.equal(retained.root, inputs[index]!.root);
    await access(retained.root);
  }
});
