// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/developerToolsGpuTraceRow1346.test.tsx
// Row 1346: Developer tools pairs an Orvlet Engine GPU trace with the latency waterfall row of the
// request it recorded. The pairing is exact (the engine's X-Request-Id, kept as the round's provider
// request id, equals the capture's request id); no other row is ever marked.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionDebugRound } from "@orvlet/shared";
import type { OrvletEngineGpuCaptureOutcome } from "@orvlet/shared/orvlet-engine";
import { gpuCaptureForRow, latencyRows } from "../src/developer-tools/requestTiming.js";
import { RequestLatencySection } from "../src/developer-tools/RequestTimingSections.js";

const engineRequest = "0f8f4d4e-3b3a-4f0e-9a51-5b9c7c2d1e6f";

function round(index: number, providerRequestId?: string): SessionDebugRound {
  return {
    eventKey: `e${index}`,
    requestId: `r${index}`,
    ...(providerRequestId ? { providerRequestId } : {}),
    requestIndex: index,
    recordedAt: index,
    usage: { inputTokens: 100, outputTokens: 8 },
    hitRate: null,
    generationDurationMs: 300,
    tokensPerSecond: 26.7,
    timing: { durationMs: 500, firstEventMs: 50, firstContentMs: 200 },
  };
}

const trace: OrvletEngineGpuCaptureOutcome = {
  path: "/Users/someone/Traces/orvlet-engine-20261011-120000.gputrace",
  error: null,
  requestId: engineRequest,
  startedAt: 1,
  finishedAt: 2,
  bytes: 433_000_000,
};

test("only the row whose provider request id is the captured engine request matches", () => {
  const { rows } = latencyRows([round(1, "another-provider-id"), round(2, engineRequest.toUpperCase()), round(3)]);
  const matched = rows.filter((row) => gpuCaptureForRow(row, trace) !== null).map((row) => row.requestId);
  assert.deepEqual(matched, ["r2"], "case-insensitive UUID match, one row only");
  assert.equal(gpuCaptureForRow(rows[0]!, null), null);
  assert.equal(gpuCaptureForRow(rows[0]!, { ...trace, requestId: null }), null);
  assert.equal(gpuCaptureForRow({ providerRequestId: undefined }, trace), null, "a round without the id never matches");
});

test("the waterfall row of the captured request shows its trace and Reveal in Finder", () => {
  const html = renderToStaticMarkup(createElement(RequestLatencySection, {
    rounds: [round(1, "another-provider-id"), round(2, engineRequest)],
    gpuCapture: trace,
    onRevealTrace: () => undefined,
  }));
  assert.equal(html.match(/data-testid="developer-tools-latency-gpu-trace"/gu)?.length, 1);
  assert.match(html, new RegExp(`data-latency-request="r2"[^]*data-gpu-trace-request="${engineRequest}"`, "u"));
  assert.doesNotMatch(html, /data-latency-request="r1"[^]*data-gpu-trace-request[^]*data-latency-request="r2"/u,
    "the other row (listed after r2, latest first) has no marker");
  assert.match(html, /GPU trace/u);
  assert.match(html, /orvlet-engine-20261011-120000\.gputrace/u);
  assert.match(html, /developer-tools-latency-gpu-trace-reveal/u);
  assert.match(html, /Reveal in Finder/u);
});

test("a capture that ended without a trace says so on its row; no capture shows nothing", () => {
  const failed = renderToStaticMarkup(createElement(RequestLatencySection, {
    rounds: [round(2, engineRequest)],
    gpuCapture: { path: null, error: "The trace folder has less than 16 GB free.", requestId: engineRequest },
  }));
  assert.match(failed, /Capture ended without a trace: The trace folder has less than 16 GB free\./u);
  assert.doesNotMatch(failed, /Reveal in Finder/u);
  const none = renderToStaticMarkup(createElement(RequestLatencySection, { rounds: [round(2, engineRequest)] }));
  assert.doesNotMatch(none, /GPU trace/u);
});
