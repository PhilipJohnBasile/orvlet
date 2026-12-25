// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU tests for durable atomic O_CREAT | O_EXCL + fsync McNemar n=60 holdout seal store (#3425).

import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HoldoutAlreadySealedError,
  persistImmutableHoldoutSeal,
  verifyImmutableHoldoutSeal,
} from "../src/node/holdout-seal-store.js";

test("#3425 durable holdout seal persists atomically via O_EXCL, survives reload, blocks re-scoring, and detects tampering", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-holdout-seal-"));
  const sealPath = join(dir, "evidence", "receipts", "sealed_cert_n60_LOCKED.json");
  try {
    const manifestSha = "a".repeat(64);
    const created = await persistImmutableHoldoutSeal(sealPath, {
      benchmarkId: "swe-holdout-n60-v1",
      holdoutManifestSha256: manifestSha,
      candidateId: "local-candidate",
      baselineId: "qwen3.5-base",
      totalCases: 60,
      candidateWins: 12,
      baselineWins: 2,
      bothPass: 30,
      bothFail: 16,
      repoOverlapCount: 0,
      sealedAtIso: "2026-12-01T23:30:00.000Z",
    });
    assert.equal(created.locked, true);
    assert.equal(created.totalCases, 60);
    assert.ok(created.exactMcNemarPValue > 0 && created.exactMcNemarPValue < 0.02);
    assert.match(created.sealSha256, /^[a-f0-9]{64}$/u);

    // Reloading & verifying across restart passes cleanly.
    const verified = await verifyImmutableHoldoutSeal(sealPath);
    assert.equal(verified.ok, true);
    if (verified.ok) assert.equal(verified.seal.sealSha256, created.sealSha256);

    // Second write attempt fails closed with HoldoutAlreadySealedError (EEXIST).
    await assert.rejects(
      () =>
        persistImmutableHoldoutSeal(sealPath, {
          benchmarkId: "swe-holdout-n60-v1",
          holdoutManifestSha256: manifestSha,
          candidateId: "local-candidate-retry",
          baselineId: "qwen3.5-base",
          totalCases: 60,
          candidateWins: 15,
          baselineWins: 1,
          bothPass: 30,
          bothFail: 14,
          repoOverlapCount: 0,
        }),
      HoldoutAlreadySealedError,
    );

    // Rejects non-n=60 or non-zero repoOverlap before touching disk.
    const badPath = join(dir, "bad-seal.json");
    await assert.rejects(() =>
      persistImmutableHoldoutSeal(badPath, {
        benchmarkId: "swe-holdout-bad",
        holdoutManifestSha256: manifestSha,
        candidateId: "c",
        baselineId: "b",
        totalCases: 59,
        candidateWins: 10,
        baselineWins: 1,
        bothPass: 30,
        bothFail: 18,
        repoOverlapCount: 0,
      }),
    );
    await assert.rejects(() =>
      persistImmutableHoldoutSeal(badPath, {
        benchmarkId: "swe-holdout-overlap",
        holdoutManifestSha256: manifestSha,
        candidateId: "c",
        baselineId: "b",
        totalCases: 60,
        candidateWins: 10,
        baselineWins: 1,
        bothPass: 30,
        bothFail: 19,
        repoOverlapCount: 1,
      }),
    );

    // Tampering with the persisted file fails SHA-256 verification.
    await chmod(sealPath, 0o644);
    const parsed = JSON.parse(await readFile(sealPath, "utf8")) as Record<string, unknown>;
    parsed.candidateWins = 13;
    parsed.bothFail = 15;
    await writeFile(sealPath, JSON.stringify(parsed, null, 2), "utf8");
    const tampered = await verifyImmutableHoldoutSeal(sealPath);
    assert.equal(tampered.ok, false);
  } finally {
    await chmod(sealPath, 0o644).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
