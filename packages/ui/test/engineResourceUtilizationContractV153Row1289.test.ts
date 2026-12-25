// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineResourceUtilizationContractV153Row1289.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  orvletEngineMonitorSnapshotSchema,
  orvletEngineResourceUtilizationSchema,
  type OrvletEngineResourceUtilization,
} from "@orvlet/shared/orvlet-engine-monitor";

const current: OrvletEngineResourceUtilization = {
  sampledAt: 1_800_000_000,
  cpuPercent: 34.5,
  gpuPercent: null,
  gpuSource: "ioregistry-best-effort",
};

test("the source, confidence and Neural Engine fields can only state the documented counters", () => {
  const sourced: OrvletEngineResourceUtilization = {
    ...current,
    cpuSource: "host-processor-info",
    cpuWindowSeconds: 1.004,
    cpuConfidence: "documented-counter",
    gpuConfidence: "best-effort",
    scope: "system",
    neuralEngine: "unavailable",
  };
  assert.deepEqual(orvletEngineResourceUtilizationSchema.parse(sourced), sourced);
  const accepts = (overrides: Record<string, unknown>) => orvletEngineResourceUtilizationSchema.safeParse({ ...sourced, ...overrides }).success;
  assert.equal(accepts({ neuralEngine: "measured" }), false, "an engine cannot report a Neural Engine reading");
  assert.equal(accepts({ neuralEnginePercent: 12, neuralEngine: "available" }), false);
  assert.equal(accepts({ gpuConfidence: "documented-counter" }), false, "the GPU property is never promoted to a documented counter");
  assert.equal(accepts({ cpuSource: "inferred" }), false);
  assert.equal(accepts({ scope: "process" }), false);
  assert.equal(accepts({ cpuWindowSeconds: 0 }), false);
});

test("the additive snapshot contract bounds utilization and accepts legacy snapshots", () => {
  assert.deepEqual(orvletEngineResourceUtilizationSchema.parse(current), current);
  assert.equal(orvletEngineResourceUtilizationSchema.safeParse({ ...current, cpuPercent: 100.1 }).success, false);
  assert.equal(orvletEngineResourceUtilizationSchema.safeParse({ ...current, gpuSource: "exact" }).success, false);

  const legacy = orvletEngineMonitorSnapshotSchema.parse({
    metrics: {
      startedAt: 1, uptimeSeconds: 1,
      totals: {
        requests: 0, completed: 0, rejected: 0, failed: 0, cancelled: 0, generationRequests: 0,
        promptTokens: 0, cachedPromptTokens: 0, outputTokens: 0, promptCacheHits: 0, promptCacheReuseRatio: 0,
      },
      live: { generating: false, model: null, tokensPerSecond: null, outputTokens: 0 },
      recent: [],
    },
    system: { physicalBytes: 1 }, logs: [],
  });
  assert.equal(legacy.resourceUtilization, undefined);
});
