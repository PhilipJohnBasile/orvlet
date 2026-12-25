// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineRequestFlowRow1591.test.tsx
// Row 1591 (specs/orvlet-engine-request-flow-row-1591.md): the Engine page's measured request flow.
// Waterfall geometry on the request's own scale, the stage breakdown of the measured passes, the
// span table, explicit "not reported" rows with the engine's reasons, and the evidence export.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { orvletEngineRequestFlowSchema, type OrvletEngineRequestFlow } from "@orvlet/shared";
import { EngineRequestFlowBody } from "../src/settings/model-library/EngineRequestFlowView.js";
import {
  decodeLanes,
  decodePass,
  flowExportFileName,
  flowExportText,
  notReportedRows,
  promptStageTotals,
  stageRows,
  waterfallRows,
} from "../src/settings/model-library/engineRequestFlow.js";

const requestId = "3c1f0b8e-8f7d-4c55-9a1e-0d9e3c2b1a00";

function measuredFlow(): OrvletEngineRequestFlow {
  return orvletEngineRequestFlowSchema.parse({
    object: "orvlet.request_flow",
    requestId,
    time: 1_800_000_000,
    route: "/v1/chat/completions",
    model: "mlx-community/OLMoE-1B-7B-0125-Instruct-4bit",
    outcome: "completed",
    status: 200,
    durationMs: 1000,
    tokens: { prompt: 40, cachedPrompt: 0, generated: 21, outputUpdates: 21 },
    metrics: { timeToFirstTokenMs: 200, decodeTokensPerSecond: 40, storageBytesRead: 0, storagePageIns: 0 },
    overlapped: false,
    spans: [
      { id: "request", kind: "request", name: "Request", startMs: 0, durationMs: 1000 },
      { id: "queue", parent: "request", kind: "request", name: "Queue and model admission", startMs: 0, durationMs: 100 },
      { id: "promptProcessing", parent: "request", kind: "request", name: "Prompt processing", startMs: 100, durationMs: 80 },
      { id: "firstToken", parent: "request", kind: "request", name: "First token", startMs: 180, durationMs: 20 },
      { id: "decode", parent: "request", kind: "request", name: "Decode", startMs: 200, durationMs: 500 },
      { id: "finish", parent: "request", kind: "request", name: "Finish and response", startMs: 700, durationMs: 300 },
      { id: "pass0", parent: "request", kind: "pass", name: "Measured prompt pass 1", startMs: 110, durationMs: 60, tokens: 40, cacheOffset: 0 },
      { id: "pass1", parent: "request", kind: "pass", name: "Measured decode pass", startMs: 200, durationMs: 10, tokens: 1, cacheOffset: 40 },
      { id: "pass1.s0", parent: "pass1", kind: "stage", name: "embedding", startMs: 200, durationMs: 1 },
      { id: "pass1.s1", parent: "pass1", kind: "stage", name: "attention · layer 0", startMs: 201, durationMs: 4 },
      { id: "pass1.s2", parent: "pass1", kind: "stage", name: "router · layer 0", startMs: 205, durationMs: 1 },
      { id: "pass1.s3", parent: "pass1", kind: "stage", name: "expertCompute · layer 0", startMs: 206, durationMs: 3 },
      { id: "pass1.s4", parent: "pass1", kind: "stage", name: "outputHead", startMs: 209, durationMs: 1 },
    ],
    stages: {
      architecture: "olmoe",
      layers: 1,
      method: "Each stage boundary evaluates the stage's output (MLX eval) and reads the clock.",
      passes: [
        { index: 0, phase: "prompt", tokens: 40, cacheOffset: 0, startMs: 110, durationMs: 60,
          stages: [{ stage: "attention", ms: 30, boundaries: 1 }, { stage: "expertCompute", ms: 30, boundaries: 1 }] },
        { index: 1, phase: "decode", tokens: 1, cacheOffset: 40, startMs: 200, durationMs: 10,
          stages: [
            { stage: "embedding", ms: 1, boundaries: 1 }, { stage: "attention", ms: 4, boundaries: 1 },
            { stage: "router", ms: 1, boundaries: 1 }, { stage: "expertCompute", ms: 3, boundaries: 1 },
            { stage: "outputHead", ms: 1, boundaries: 1 },
          ],
          spans: [
            { stage: "embedding", startMs: 200, durationMs: 1 }, { stage: "attention", layer: 0, startMs: 201, durationMs: 4 },
            { stage: "router", layer: 0, startMs: 205, durationMs: 1 }, { stage: "expertCompute", layer: 0, startMs: 206, durationMs: 3 },
            { stage: "outputHead", startMs: 209, durationMs: 1 },
          ] },
      ],
      expertCacheUnavailable: "the loaded model's experts are resident; this runtime path has no expert cache",
    },
    notReported: {},
  });
}

test("the waterfall puts every request span and measured pass on the request's own scale", () => {
  const rows = waterfallRows(measuredFlow());
  assert.deepEqual(rows.map((row) => row.id), ["queue", "promptProcessing", "pass0", "firstToken", "decode", "pass1", "finish"]);
  const decode = rows.find((row) => row.id === "decode")!;
  assert.equal(decode.leftPercent, 20);
  assert.equal(decode.widthPercent, 50);
  for (const row of rows) {
    assert.ok(row.leftPercent >= 0 && row.widthPercent >= 0 && row.leftPercent + row.widthPercent <= 100.0001);
  }
  assert.ok(!rows.some((row) => row.id === "request" || row.id.includes(".s")), "the root and stage spans are not request rows");
});

test("the stage breakdown and decode lanes come from the measured passes only", () => {
  const flow = measuredFlow();
  const decode = decodePass(flow)!;
  const rows = stageRows(decode);
  assert.deepEqual(rows.map((row) => row.label), ["Embedding", "Attention with KV cache", "Router", "Expert compute", "Output head"]);
  assert.equal(rows.find((row) => row.stage === "attention")!.share, 0.4);
  const lanes = decodeLanes(decode);
  assert.equal(lanes.find((lane) => lane.stage === "expertCompute")!.segments[0]!.leftPercent, 60);
  const prompt = promptStageTotals(flow)!;
  assert.equal(prompt.tokens, 40);
  assert.deepEqual(prompt.stages.map((stage) => stage.stage), ["attention", "expertCompute"]);
});

test("the rendered flow shows the measured values, stages and span table", () => {
  const html = renderToStaticMarkup(createElement(EngineRequestFlowBody, { flow: measuredFlow(), onExport: () => undefined }));
  assert.match(html, /data-testid="engine-request-flow-ttft"[^]*200\.0 ms/u);
  assert.match(html, /data-testid="engine-request-flow-decode-rate"[^]*40\.0 tok\/s/u);
  assert.match(html, /data-testid="engine-request-flow-storage"[^]*0 B/u, "a measured zero is shown as zero");
  assert.equal(html.match(/data-testid="engine-request-flow-waterfall-row"/gu)?.length, 7);
  assert.match(html, /data-testid="engine-request-flow-decode-stages"/u);
  assert.match(html, /Router/u);
  assert.match(html, /Expert compute/u);
  assert.equal(html.match(/data-testid="engine-request-flow-span-row"/gu)?.length, 13);
  assert.match(html, /Expert cache: the loaded model&#x27;s experts are resident/u);
  assert.match(html, /data-testid="engine-request-flow-export"/u);
  assert.doesNotMatch(html, /not reported/u, "every summary value of this flow was measured");
});

test("a flow without measurements says not reported with the engine's reasons", () => {
  const flow = orvletEngineRequestFlowSchema.parse({
    ...measuredFlow(),
    metrics: {},
    stages: null,
    spans: [{ id: "request", kind: "request", name: "Request", startMs: 0, durationMs: 10 }],
    notReported: {
      timeToFirstTokenMs: "no output was generated",
      decodeTokensPerSecond: "fewer than two generated tokens or no decode interval",
      storageBytesRead: "the kernel did not report this process's storage counters",
      stages: "model stages were not measured for this request (arm Measure model stages first)",
    },
  });
  const html = renderToStaticMarkup(createElement(EngineRequestFlowBody, { flow }));
  assert.equal(html.match(/>not reported</gu)?.length, 3);
  assert.match(html, /data-testid="engine-request-flow-stages-unavailable"[^]*arm Measure model stages first/u);
  assert.deepEqual(notReportedRows(flow).map((row) => row.label), [
    "Time to first token", "Decode tokens per second", "Storage bytes read", "Model stages",
  ]);
  assert.doesNotMatch(html, /engine-request-flow-export/u, "no export without a save dialog");
});

test("the evidence export is the engine's flow object unchanged", () => {
  const flow = measuredFlow();
  assert.deepEqual(JSON.parse(flowExportText(flow)), flow);
  assert.equal(flowExportFileName(flow), "orvlet-request-flow-2027-01-15T08-00-00-3c1f0b8e.json");
});
