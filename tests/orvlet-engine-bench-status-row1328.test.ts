// Run with: pnpm exec tsx --test tests/orvlet-engine-bench-status-row1328.test.ts
// Row 1328: the benchmark output must carry the effective prefill chunk the engine really used,
// not only the requested one, so an align-on arm cannot be mistaken for its neighbour.
import assert from "node:assert/strict";
import test from "node:test";
import { benchEngineStatus } from "../packages/desktop/native/orvlet-engine/bench/bench-engine-status.mjs";

test("row 1328: the bench status keeps the effective prefill chunk and memory", () => {
  assert.deepEqual(
    benchEngineStatus({
      model: { prefillChunk: 1984, contextTokens: 32_768 },
      memory: { mlxPeakBytes: 12_345, processFootprintBytes: 23_456 },
    }),
    { prefillChunk: 1984, mlxPeakBytes: 12_345, processFootprintBytes: 23_456, contextTokens: 32_768 },
  );
});

test("row 1328: a server without those fields adds nothing invented", () => {
  assert.deepEqual(benchEngineStatus({}), {
    prefillChunk: undefined,
    mlxPeakBytes: undefined,
    processFootprintBytes: undefined,
    contextTokens: undefined,
  });
  assert.deepEqual(benchEngineStatus({ model: null }), {
    prefillChunk: undefined,
    mlxPeakBytes: undefined,
    processFootprintBytes: undefined,
    contextTokens: undefined,
  });
});
