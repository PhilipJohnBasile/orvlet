// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  MIN_BLIND_HOLDOUT_POST_CUTOFF_CASES,
  MIN_BLIND_HOLDOUT_UNSEEN_REPOS,
  pairedBootstrapLowerBound,
} from "../packages/shared/src/anti-goodhart-retrieval.ts";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const id = z.string().trim().min(1).max(200);
const repoPath = z.string().min(1).max(4096).refine(
  (value) => value.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
    !value.includes("\\") && !value.includes(String.fromCharCode(0)),
  "Expected a canonical repository-relative path.",
);
const prNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const caseSchema = z.object({
  caseId: id,
  repoId: id,
  baseRevision: revision,
  prNumber,
  querySha256: sha256,
  mergedAt: z.iso.datetime(),
  relevantPaths: z.array(repoPath).min(1).max(1000),
}).strict();
const manifestSchema = z.object({
  version: z.literal(1),
  cutoffUtc: z.iso.datetime(),
  tokenBudget: z.number().int().positive().max(1_000_000),
  cases: z.array(caseSchema).min(MIN_BLIND_HOLDOUT_POST_CUTOFF_CASES).max(1000),
}).strict();
const rankedArm = z.object({
  querySha256: sha256,
  latencyMs: z.number().finite().nonnegative(),
  hits: z.array(z.object({ path: repoPath, contextTokens: z.number().int().positive().max(1_000_000) }).strict()).max(100),
}).strict();
const rankedCase = z.object({
  caseId: id,
  repoId: id,
  baseRevision: revision,
  prNumber,
  baseline: rankedArm,
  candidate: rankedArm,
}).strict();
const receiptSchema = z.object({
  version: z.literal(1),
  holdoutManifestSha256: sha256,
  baseline: z.object({ name: z.literal("ICodeMapService"), buildRevision: revision }).strict(),
  candidate: z.object({ name: z.literal("orvlet-agent-locator"), buildRevision: revision }).strict(),
  cases: z.array(rankedCase).min(MIN_BLIND_HOLDOUT_POST_CUTOFF_CASES).max(1000),
}).strict();

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const average = (samples: number[]) => samples.reduce((sum, value) => sum + value, 0) / samples.length;
const p95 = (latencies: number[]) => [...latencies].sort((a, b) => a - b)[Math.ceil(latencies.length * 0.95) - 1]!;

function scoreArm(arm: z.infer<typeof rankedArm>, relevant: ReadonlySet<string>, budget: number, label: string) {
  const paths = new Set(arm.hits.map(({ path }) => path));
  if (paths.size !== arm.hits.length) throw new Error(`${label} has duplicate ranking paths.`);
  if (arm.hits.reduce((sum, hit) => sum + hit.contextTokens, 0) > budget) {
    throw new Error(`${label} exceeds the pinned token budget.`);
  }
  const first = arm.hits.findIndex(({ path }) => relevant.has(path));
  return {
    reciprocalRank: first === -1 ? 0 : 1 / (first + 1),
    precisionAt5: arm.hits.slice(0, 5).filter(({ path }) => relevant.has(path)).length / 5,
    latencyMs: arm.latencyMs,
  };
}

export function scoreTier2Holdout(manifestBytes: Uint8Array, manifestPin: string, rawReceipt: unknown) {
  const manifestSha256 = hash(manifestBytes);
  if (sha256.parse(manifestPin) !== manifestSha256) throw new Error("Holdout manifest differs from the evaluator pin.");
  const manifest = manifestSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)));
  const actual = receiptSchema.parse(rawReceipt);
  if (manifestSha256 !== actual.holdoutManifestSha256 || actual.cases.length !== manifest.cases.length) {
    throw new Error("Ranking receipt does not match the frozen manifest.");
  }
  const ids = new Set<string>();
  const repositories = new Set<string>();
  const pullRequests = new Set<string>();
  const cutoff = Date.parse(manifest.cutoffUtc);
  const paired = manifest.cases.map((expected, index) => {
    const observed = actual.cases[index]!;
    const { caseId, repoId, baseRevision, prNumber, querySha256 } = expected;
    const prKey = JSON.stringify([repoId, prNumber]);
    if (ids.has(caseId) || Date.parse(expected.mergedAt) <= cutoff) throw new Error("Manifest has duplicate or pre-cutoff cases.");
    if (pullRequests.has(prKey)) throw new Error("Manifest has duplicate repository/PR identities.");
    pullRequests.add(prKey);
    if (observed.repoId !== repoId || observed.caseId !== caseId || observed.baseRevision !== baseRevision || observed.prNumber !== prNumber) {
      throw new Error(`Frozen case differs at ordinal ${index + 1}.`);
    }
    if (observed.baseline.querySha256 !== querySha256 || observed.candidate.querySha256 !== querySha256) {
      throw new Error(`Rankers must use the query pinned for case ordinal ${index + 1}.`);
    }
    ids.add(caseId);
    repositories.add(repoId);
    const relevant = new Set(expected.relevantPaths);
    if (relevant.size !== expected.relevantPaths.length) throw new Error(`${caseId} has duplicate label paths.`);
    return {
      repoId,
      caseId,
      baseline: scoreArm(observed.baseline, relevant, manifest.tokenBudget, `${caseId} baseline`),
      candidate: scoreArm(observed.candidate, relevant, manifest.tokenBudget, `${caseId} candidate`),
    };
  });
  if (repositories.size < MIN_BLIND_HOLDOUT_UNSEEN_REPOS) throw new Error("Manifest requires at least five repositories.");
  const summarize = (arm: "baseline" | "candidate") => ({
    mrr: average(paired.map((row) => row[arm].reciprocalRank)),
    precisionAt5: average(paired.map((row) => row[arm].precisionAt5)),
    p95LatencyMs: p95(paired.map((row) => row[arm].latencyMs)),
  });
  const baseline = summarize("baseline");
  const candidate = summarize("candidate");
  const mrrLift = candidate.mrr - baseline.mrr;
  const lowerBound = pairedBootstrapLowerBound(paired.map((row) => row.candidate.reciprocalRank - row.baseline.reciprocalRank));
  const thresholdsPass = mrrLift + 1e-12 >= 0.05 && candidate.precisionAt5 + 1e-12 >= 0.60 &&
    lowerBound > 0 && candidate.p95LatencyMs < 50;
  return {
    cutoffUtc: manifest.cutoffUtc, tokenBudget: manifest.tokenBudget,
    buildRevisions: { baseline: actual.baseline.buildRevision, candidate: actual.candidate.buildRevision },
    manifestSha256, unseenRepoCount: repositories.size, postCutoffCaseCount: paired.length,
    holdoutSliceSha256: hash(JSON.stringify(paired.map(({ repoId, caseId }) => [repoId, caseId]))),
    baseline, candidate, mrrLift, pairedBootstrapLowerBound: lowerBound, thresholdsPass,
    retrievalCases: paired.map(({ repoId, caseId, baseline: b, candidate: c }) => ({
      repoId, caseId, baseline: b.reciprocalRank, candidate: c.reciprocalRank,
    })),
  };
}

async function readEvidence(path: string): Promise<Uint8Array> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > 32 * 1024 * 1024) throw new Error("Expected a regular evidence file under 32 MiB.");
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (BigInt(offset) !== before.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("Evidence changed while reading.");
    }
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [manifestPath, pin, receiptPath, ...extra] = process.argv.slice(2);
  if (!manifestPath || !pin || !receiptPath || extra.length) {
    console.error("Usage: pnpm exec tsx scripts/verify-tier2-holdout.mts <manifest> <manifest-sha256> <ranking-receipt>");
    process.exitCode = 2;
  } else {
    try {
      const manifest = await readEvidence(manifestPath);
      const receipt = await readEvidence(receiptPath);
      const result = scoreTier2Holdout(manifest, pin, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(receipt)));
      console.log(JSON.stringify({ ...result, rankingReceiptSha256: hash(receipt) }, null, 2));
      if (!result.thresholdsPass) process.exitCode = 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
