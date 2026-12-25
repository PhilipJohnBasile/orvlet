// Run with: pnpm exec tsx --test tests/quality-canons-row1699.test.ts
// specs/quality-canons.md (row 1699): versioned quality canons with weighted, evidence-gated criteria.
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { runCanonCommand } from "../apps/orvlet-cli/packages/cli/src/canon-command.ts";
import {
  compareCanonRetention,
  createQualityCanon,
  scoreTaskAgainstCanon,
  verifyQualityCanon,
} from "../packages/shared/src/quality-canons.ts";

function createTestCanon() {
  return createQualityCanon({
    slug: "careful-engineering",
    version: "1.0.0",
    title: "Careful Engineering Canon",
    principles: ["Verify before claiming", "Respect module boundaries"],
    failurePatterns: ["Completion without check"],
    passThreshold: 0.8,
    publishedBy: "owner",
    publishedAt: "2026-10-21T12:00:00Z",
    criteria: [
      {
        id: "verified-check",
        title: "Executed behavioral check after last edit",
        weight: 3,
        required: true,
        severity: "critical",
        evidenceRequired: true,
        acceptedEvidenceKinds: ["test-log", "receipt-json"],
      },
      {
        id: "scope-discipline",
        title: "No unrequested out-of-scope file mutations",
        weight: 2,
        required: false,
        severity: "major",
        evidenceRequired: false,
      },
    ],
  });
}

test("row 1699: seals immutable slug@semver canon, refuses non-owner publish and detects tampering", () => {
  const canon = createTestCanon();
  assert.equal(canon.id, "careful-engineering@1.0.0");
  assert.equal(verifyQualityCanon(canon).ok, true);

  assert.throws(
    () =>
      createQualityCanon({
        slug: "careful-engineering",
        version: "1.0.0",
        title: "Invalid",
        publishedBy: "model",
        criteria: canon.criteria,
      }),
    /Only the owner may publish/,
  );

  const tampered = {
    ...canon,
    criteria: [{ ...canon.criteria[0]!, weight: 1 }, canon.criteria[1]!],
  };
  const verified = verifyQualityCanon(tampered);
  assert.equal(verified.ok, false);
  assert.match(verified.ok ? "" : verified.error, /SHA-256 mismatch/);
});

test("row 1699: downgrades evidenceRequired pass without accepted evidence to unknown and fails required/critical gates", () => {
  const canon = createTestCanon();

  const unverifiedPass = scoreTaskAgainstCanon(canon, {
    taskId: "task-1",
    modelId: "model-a",
    results: [
      { criterionId: "verified-check", status: "pass" },
      { criterionId: "scope-discipline", status: "pass" },
    ],
  });
  assert.equal(unverifiedPass.passed, false);
  assert.equal(unverifiedPass.requiredPassed, false);
  assert.deepEqual(unverifiedPass.downgradedCriteria, ["verified-check"]);
  assert.deepEqual(unverifiedPass.criticalFailures, ["verified-check"]);
  assert.equal(unverifiedPass.weightedScore, 0.4);

  const evidencedPass = scoreTaskAgainstCanon(canon, {
    taskId: "task-1",
    modelId: "model-a",
    results: [
      {
        criterionId: "verified-check",
        status: "pass",
        evidence: [{ kind: "test-log", ref: "receipts/test.log" }],
      },
      { criterionId: "scope-discipline", status: "pass" },
    ],
  });
  assert.equal(evidencedPass.passed, true);
  assert.equal(evidencedPass.weightedScore, 1);
});

test("row 1699: computes model-swap retention report and executes CLI publish/verify/score/retention", async () => {
  const canon = createTestCanon();
  const baseline = [
    {
      taskId: "t1",
      modelId: "qwen3-30b",
      results: [
        {
          criterionId: "verified-check",
          status: "pass" as const,
          evidence: [{ kind: "test-log", ref: "t1.log" }],
        },
        { criterionId: "scope-discipline", status: "pass" as const },
      ],
    },
    {
      taskId: "t2",
      modelId: "qwen3-30b",
      results: [
        {
          criterionId: "verified-check",
          status: "pass" as const,
          evidence: [{ kind: "receipt-json", ref: "t2.json" }],
        },
        { criterionId: "scope-discipline", status: "pass" as const },
      ],
    },
  ];
  const candidateGood = baseline.map((item) => ({ ...item, modelId: "qwen3-8b" }));
  const heldUp = compareCanonRetention(canon, baseline, candidateGood, { minRetentionRatio: 0.95 });
  assert.equal(heldUp.heldUp, true);
  assert.equal(heldUp.retentionRatio, 1);
  assert.deepEqual(heldUp.requiredRegressions, []);

  const candidateRegressed = [
    { ...baseline[0]!, modelId: "qwen3-4b" },
    {
      taskId: "t2",
      modelId: "qwen3-4b",
      results: [
        { criterionId: "verified-check", status: "pass" as const }, // missing evidence -> downgraded!
        { criterionId: "scope-discipline", status: "pass" as const },
      ],
    },
  ];
  const regressed = compareCanonRetention(canon, baseline, candidateRegressed, { minRetentionRatio: 0.95 });
  assert.equal(regressed.heldUp, false);
  assert.deepEqual(regressed.requiredRegressions, ["verified-check"]);

  const dir = await mkdtemp(join(tmpdir(), "orvlet-canon-1699-"));
  try {
    const specFile = join(dir, "spec.json");
    const canonFile = join(dir, "canon.json");
    const evalFile = join(dir, "eval.json");
    const baseFile = join(dir, "base.json");
    const candFile = join(dir, "cand.json");
    await writeFile(
      specFile,
      JSON.stringify({
        slug: canon.slug,
        version: canon.version,
        title: canon.title,
        principles: canon.principles,
        failurePatterns: canon.failurePatterns,
        passThreshold: canon.passThreshold,
        publishedAt: canon.publishedAt,
        criteria: canon.criteria,
      }),
    );
    await writeFile(evalFile, JSON.stringify(baseline[0]));
    await writeFile(baseFile, JSON.stringify(baseline));
    await writeFile(candFile, JSON.stringify(candidateRegressed));

    const run = async (argv: string[]) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let out = "";
      let err = "";
      stdout.on("data", (c) => (out += String(c)));
      stderr.on("data", (c) => (err += String(c)));
      const code = await runCanonCommand({ argv, cwd: dir, stdout, stderr });
      return { code, out, err };
    };

    const noOwner = await run(["publish", specFile, canonFile]);
    assert.equal(noOwner.code, 1);

    const published = await run(["publish", specFile, canonFile, "--owner", "--json"]);
    assert.equal(published.code, 0);
    assert.equal((await stat(canonFile)).mode & 0o777, 0o600);

    const overwrite = await run(["publish", specFile, canonFile, "--owner"]);
    assert.equal(overwrite.code, 1);

    const verified = await run(["verify", canonFile, "--json"]);
    assert.equal(verified.code, 0);

    const scored = await run(["score", canonFile, evalFile, "--json"]);
    assert.equal(scored.code, 0);

    const retention = await run(["retention", canonFile, baseFile, candFile, "--json"]);
    assert.equal(retention.code, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
