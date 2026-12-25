// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Behavior tests for Row 3430 (FM #79): visible-only verifier anti-leakage projection,
// true p99 telemetry with trace-backed max_ms fallback and p95 alias rejection, and atomic
// O_EXCL certification lock acquisition/release under concurrency.
// Run with: pnpm exec tsx --test packages/shared/test/cert-lock-and-p99-telemetry.row3430.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { projectVisibleVerifierInput } from "../src/agent-harness-guards.js";
import {
  buildCodingAgentTelemetryReport,
  type CodingAgentTurnTelemetry,
} from "../src/cli-and-ops/harness-presets-and-telemetry.js";
import {
  acquireCertificationLock,
  CertificationLockBusyError,
  withCertificationLock,
} from "../src/node/holdout-seal-store.js";

test("#3430 projectVisibleVerifierInput strips hidden reasoning, scratchpads, private tool outputs, and grader sidecars", () => {
  const projected = projectVisibleVerifierInput({
    messages: [
      {
        role: "assistant",
        content: "<think>secret chain of thought</think>Fixed add(a, b).<scratchpad>private draft</scratchpad>",
        reasoning_content: "TOP_SECRET_REASONING",
        thinking: "HIDDEN_THINKING",
        scratchpad: "HIDDEN_SCRATCHPAD",
        grade_reason: "ORACLE_GRADER_NOTE",
        gold_patch: "DIFF_GOLD_SECRET",
        private_oracle: "PRIVATE_ORACLE_DATA",
      },
      {
        role: "assistant",
        content: "Visible prefix <private>unterminated hidden block",
      },
    ],
    toolObservations: [
      {
        name: "run_pytest",
        callFingerprint: "a".repeat(64),
        visibility: "agent",
        outcome: "ok",
        exitCode: 0,
        stdout: "<think>hidden</think>3 passed in 0.04s",
        grade_reason: "HIDDEN_SIDE_CHANNEL",
      },
      {
        name: "run_pytest",
        callFingerprint: "b".repeat(64),
        visibility: "private",
        outcome: "ok",
        exitCode: 0,
        stdout: "PRIVATE_HIDDEN_TEST_SUITE_STDOUT",
      },
    ],
  });

  const serialized = JSON.stringify(projected);
  assert.doesNotMatch(
    serialized,
    /TOP_SECRET_REASONING|HIDDEN_THINKING|HIDDEN_SCRATCHPAD|ORACLE_GRADER_NOTE|DIFF_GOLD_SECRET|PRIVATE_ORACLE_DATA|secret chain of thought|private draft|unterminated hidden block|PRIVATE_HIDDEN_TEST_SUITE_STDOUT|HIDDEN_SIDE_CHANNEL/u,
  );
  assert.equal(projected.messages.length, 2);
  assert.equal(projected.messages[0]!.content, "Fixed add(a, b).");
  assert.equal(projected.messages[1]!.content, "Visible prefix");
  assert.equal(projected.toolObservations.length, 1);
  assert.equal(projected.toolObservations[0]!.stdout, "3 passed in 0.04s");
  assert.equal(projected.hiddenReasoningFieldsStripped, 6);
  assert.equal(projected.privateToolObservationsStripped, 1);
  assert.ok(projected.hiddenSpansStripped >= 4);
});

test("#3430 buildCodingAgentTelemetryReport computes true p99 from samples, uses trace-backed max_ms fallback, and rejects p95 aliasing", () => {
  const baseTurn: Omit<CodingAgentTurnTelemetry, "taskId" | "agentWallMs" | "totalTaskWallMs"> = {
    presetId: "structured-tools",
    passed: true,
    inputTokens: 100,
    cachedInputTokens: 50,
    outputTokens: 25,
    toolCalls: [{ toolName: "read_file", scope: "main" }],
    refusalOutcome: "none",
    requestedModel: "local-coder",
    servedModel: "local-coder",
  };

  // 1. Direct samples -> true nearest-rank p99 (99 on 1..100).
  const direct = buildCodingAgentTelemetryReport(
    "structured-tools",
    Array.from({ length: 100 }, (_, i) => ({
      ...baseTurn,
      taskId: `t-${i}`,
      agentWallMs: i + 1,
      totalTaskWallMs: (i + 1) * 2,
    })),
  );
  assert.equal(direct.agentWallLatency.p99_ms, 99);
  assert.equal(direct.agentWallLatencyP99.source, "samples");
  assert.equal(direct.agentWallLatencyP99.max_ms, 100);
  assert.equal(direct.agentWallLatencyP99.rejectedP95Alias, false);

  // 2. Missing wall samples with trace-backed samples -> true p99 from trace samples.
  const fromTraceSamples = buildCodingAgentTelemetryReport("structured-tools", [
    {
      ...baseTurn,
      taskId: "t-trace-samples",
      agentWallMs: 0,
      agentWallMsMissing: true,
      totalTaskWallMs: 0,
      totalTaskWallMsMissing: true,
      traceLatencySamplesMs: [10, 20, 30, 40, 50, 60, 70, 80, 90, 500],
    },
  ]);
  assert.equal(fromTraceSamples.agentWallLatency.p99_ms, 500);
  assert.equal(fromTraceSamples.agentWallLatencyP99.source, "samples");

  // 3. Missing wall & trace samples -> conservative max_ms fallback + p95 alias rejection flag.
  const fallback = buildCodingAgentTelemetryReport("structured-tools", [
    {
      ...baseTurn,
      taskId: "t-trace-max",
      agentWallMs: 0,
      agentWallMsMissing: true,
      totalTaskWallMs: 0,
      totalTaskWallMsMissing: true,
      traceLatencyMaxMs: 740,
      reportedP95Ms: 220,
      claimedP99Ms: 220,
    },
  ]);
  assert.equal(fallback.agentWallLatency.p99_ms, 740);
  assert.equal(fallback.agentWallLatencyP99.source, "conservative_max_fallback");
  assert.equal(fallback.agentWallLatencyP99.rejectedP95Alias, true);

  // 4. No samples and no trace fallback -> null p99 and source "none".
  const none = buildCodingAgentTelemetryReport("structured-tools", [
    {
      ...baseTurn,
      taskId: "t-none",
      agentWallMs: 0,
      agentWallMsMissing: true,
      totalTaskWallMs: 0,
      totalTaskWallMsMissing: true,
    },
  ]);
  assert.deepEqual(none.agentWallLatency, { samples_ms: [], p99_ms: null });
  assert.equal(none.agentWallLatencyP99.source, "none");
});

test("#3430 atomic O_EXCL certification lock enforces strict mutual exclusion under 16-way concurrency and owner-verified release", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3430-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = join(dir, "cert", "n60.lock");

  // 16 concurrent contenders -> strictly 1 acquires, 15 fail with CertificationLockBusyError.
  const attempts = await Promise.allSettled(
    Array.from({ length: 16 }, (_, idx) =>
      acquireCertificationLock(lockPath, { benchmarkId: "cert-race", ownerId: `worker-${idx}` }),
    ),
  );
  const winners = attempts.filter((a) => a.status === "fulfilled");
  const losers = attempts.filter((a) => a.status === "rejected");
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 15);
  for (const loser of losers) assert.ok(loser.reason instanceof CertificationLockBusyError);

  const firstLock = winners[0]!.value;
  assert.equal((await stat(lockPath)).mode & 0o777, 0o600);

  // Release unlinks the lock and allows immediate re-acquisition by a new owner.
  assert.equal(await firstLock.release(), true);
  await assert.rejects(() => stat(lockPath));

  const secondLock = await acquireCertificationLock(lockPath, { benchmarkId: "cert-race", ownerId: "worker-next" });
  // Stale duplicate release from firstLock must NOT remove secondLock!
  assert.equal(await firstLock.release(), false);
  assert.equal((await stat(lockPath)).isFile(), true);
  assert.equal(await secondLock.release(), true);

  // withCertificationLock releases cleanly even when the critical section throws.
  await assert.rejects(
    () =>
      withCertificationLock(lockPath, async () => {
        throw new Error("simulated cert error");
      }),
    /simulated cert error/u,
  );
  await assert.rejects(() => stat(lockPath));
});
