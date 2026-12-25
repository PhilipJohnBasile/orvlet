// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scoreTier2Holdout } from "../scripts/verify-tier2-holdout.mts";

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const revision = "a".repeat(40);

function fixture() {
  const cases = Array.from({ length: 50 }, (_, index) => ({
    caseId: `case-${index}`,
    repoId: `repo-${index % 5}`,
    baseRevision: revision,
    prNumber: index + 1,
    querySha256: hash(Buffer.from(`query-${index}`)),
    mergedAt: "2026-12-02T00:00:00Z",
    relevantPaths: ["src/expected.ts", "src/sibling.ts", "src/helper.ts"],
  }));
  const manifest = { version: 1, cutoffUtc: "2026-12-01T00:00:00Z", tokenBudget: 20, cases };
  const manifestBytes = bytes(manifest);
  const hit = (path: string) => ({ path, contextTokens: 4 });
  const receipt = {
    version: 1,
    holdoutManifestSha256: hash(manifestBytes),
    baseline: { name: "ICodeMapService", buildRevision: revision },
    candidate: { name: "orvlet-agent-locator", buildRevision: "b".repeat(40) },
    cases: cases.map(({ caseId, repoId, baseRevision, prNumber, querySha256 }, index) => ({
      caseId, repoId, baseRevision, prNumber,
      baseline: { querySha256, latencyMs: 20, hits: [hit("src/other.ts"), hit("src/expected.ts")] },
      candidate: { querySha256, latencyMs: index + 1, hits: [hit("src/expected.ts"), hit("src/sibling.ts"), hit("src/helper.ts")] },
    })),
  };
  return { manifest, receipt, manifestBytes, pin: hash(manifestBytes) };
}

test("ranked observations recompute MRR, precision with a fixed denominator, true p95 and paired evidence", () => {
  const { manifestBytes, pin, receipt } = fixture();
  const result = scoreTier2Holdout(manifestBytes, pin, receipt);
  assert.equal(result.thresholdsPass, true);
  assert.equal(result.baseline.mrr, 0.5);
  assert.equal(result.candidate.mrr, 1);
  assert.ok(Math.abs(result.candidate.precisionAt5 - 0.6) < 1e-12);
  assert.equal(result.candidate.p95LatencyMs, 48);
  assert.equal(result.mrrLift, 0.5);
  assert.equal(result.pairedBootstrapLowerBound, 0.5);
  assert.equal(result.retrievalCases.length, 50);
  assert.doesNotMatch(JSON.stringify(result), /src\/expected/u);
});

test("the evaluator rejects a changed manifest, case shuffle, duplicate paths, and over-budget hits", () => {
  const { manifest, manifestBytes, pin, receipt } = fixture();
  assert.throws(() => scoreTier2Holdout(bytes({ ...manifest, tokenBudget: 99 }), pin, receipt), /evaluator pin/u);
  const shuffled = structuredClone(receipt);
  shuffled.cases.reverse();
  assert.throws(() => scoreTier2Holdout(manifestBytes, pin, shuffled), /ordinal 1/u);
  const duplicate = structuredClone(receipt);
  duplicate.cases[0]!.candidate.hits.push(duplicate.cases[0]!.candidate.hits[0]!);
  assert.throws(() => scoreTier2Holdout(manifestBytes, pin, duplicate), /duplicate ranking paths/u);
  const overBudget = structuredClone(receipt);
  overBudget.cases[0]!.baseline.hits[0]!.contextTokens = 21;
  assert.throws(() => scoreTier2Holdout(manifestBytes, pin, overBudget), /exceeds the pinned token budget/u);
});

test("query drift and duplicate PRs relabeled as other cases fail closed", () => {
  const { manifest, manifestBytes, pin, receipt } = fixture();
  const drift = structuredClone(receipt);
  drift.cases[1]!.baseline.querySha256 = "0".repeat(64);
  assert.throws(() => scoreTier2Holdout(manifestBytes, pin, drift), /query pinned for case ordinal 2/u);
  const repeated = structuredClone(manifest);
  repeated.cases[5]!.prNumber = repeated.cases[0]!.prNumber;
  const raw = bytes(repeated);
  const receiptWithDuplicate = structuredClone(receipt);
  receiptWithDuplicate.holdoutManifestSha256 = hash(raw);
  receiptWithDuplicate.cases[5]!.prNumber = repeated.cases[5]!.prNumber;
  assert.throws(() => scoreTier2Holdout(raw, hash(raw), receiptWithDuplicate), /duplicate repository\/PR identities/u);
});

test("latency and empty rankings fail the numeric thresholds even on a valid manifest", () => {
  const { manifestBytes, pin, receipt } = fixture();
  for (const row of receipt.cases) row.candidate.latencyMs = 50;
  assert.equal(scoreTier2Holdout(manifestBytes, pin, receipt).thresholdsPass, false);
  for (const row of receipt.cases) {
    row.candidate.latencyMs = 1;
    row.candidate.hits = [];
  }
  const weak = scoreTier2Holdout(manifestBytes, pin, receipt);
  assert.equal(weak.thresholdsPass, false);
  assert.equal(weak.candidate.precisionAt5, 0);
  assert.equal(weak.mrrLift, -0.5);
});


test("the standalone scorer binds the manifest and raw ranking file at its normal entry point", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-tier2-score-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { manifestBytes, pin, receipt } = fixture();
  const manifestPath = join(directory, "manifest.json");
  const receiptPath = join(directory, "ranking.json");
  const receiptBytes = bytes(receipt);
  await writeFile(manifestPath, manifestBytes);
  await writeFile(receiptPath, receiptBytes);
  const cli = fileURLToPath(new URL("../scripts/verify-tier2-holdout.mts", import.meta.url));
  const cliArgs = ["--import", "tsx", cli];
  const score = spawnSync(process.execPath, [...cliArgs, manifestPath, pin, receiptPath], { encoding: "utf8", timeout: 8000 });
  assert.equal(score.status, 0, score.stderr);
  const report = JSON.parse(score.stdout);
  assert.equal(report.rankingReceiptSha256, hash(receiptBytes));
  assert.equal(report.manifestSha256, pin);
  assert.equal(report.thresholdsPass, true);
  const tampered = spawnSync(process.execPath, [...cliArgs, manifestPath, "0".repeat(64), receiptPath], { encoding: "utf8", timeout: 8000 });
  assert.equal(tampered.status, 1);
  assert.equal(tampered.stdout, "");
  assert.match(tampered.stderr, /differs from the evaluator pin/u);
});
