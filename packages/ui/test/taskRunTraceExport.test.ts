// specs/task-run-trace-export.md. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskRunTraceExport.test.ts
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { SessionDebugSnapshot } from "@orvlet/shared";
import { sessionDebugSnapshotSchema } from "@orvlet/shared";
import { conversationRowSchema, type ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildTaskRunTraceExport,
  taskRunTraceCoverageText,
} from "../src/lib/taskRunTraceExport.js";

const START = 1_760_000_000_000;
const TURN_ID = "private-turn-identifier";
const REQUEST_ID = "private-request-identifier";
const TOOL_CALL_ID = "private-tool-identifier";

function turn(overrides: Record<string, unknown> = {}): ConversationRow {
  return conversationRowSchema.parse({
    rowId: 1,
    turnId: TURN_ID,
    createdAt: START,
    createdAtSeq: 1,
    kind: "turnHeader",
    origin: "userInput",
    executionKind: "agent",
    state: "completedSuccess",
    startedAt: START,
    endedAt: START + 2_000,
    performance: { modelRequestCount: 1 },
    ...overrides,
  }) as ConversationRow;
}

function tool(overrides: Record<string, unknown> = {}): ConversationRow {
  return conversationRowSchema.parse({
    rowId: 2,
    turnId: TURN_ID,
    createdAt: START + 1_600,
    createdAtSeq: 2,
    kind: "toolCall",
    toolCallId: TOOL_CALL_ID,
    toolName: "Edit",
    status: "success",
    inputText: '{"file_path":"/Users/alice/private.ts"}',
    startedAt: START + 1_600,
    endedAt: START + 1_900,
    ...overrides,
  }) as ConversationRow;
}

function requestRound(overrides: Record<string, unknown> = {}) {
  return {
    eventKey: "private-event-identifier",
    requestId: REQUEST_ID,
    turnId: TURN_ID,
    timing: { durationMs: 800, admissionWaitMs: 12.5, firstEventMs: 40, firstContentMs: 80 },
    requestIndex: 1,
    recordedAt: START + 1_500,
    usage: { inputTokens: 32, outputTokens: 8, totalTokens: 40 },
    hitRate: null,
    generationDurationMs: 720,
    tokensPerSecond: 11.1,
    ...overrides,
  };
}

function debug(rounds: ReturnType<typeof requestRound>[] = [requestRound()]): SessionDebugSnapshot {
  return sessionDebugSnapshotSchema.parse({
    sessionId: "private-task-identifier",
    rounds,
    networkEntries: [],
    cache: null,
  });
}

function sequentialBytes() {
  let sequence = 0;
  return (length: number) => {
    sequence += 1;
    return new Uint8Array(length).fill(sequence);
  };
}

test("builds the saved OTLP/JSON fixture with timed turn, model request, and tool child spans", async () => {
  const result = buildTaskRunTraceExport(
    { rows: [turn(), tool()], debug: debug(), randomBytes: sequentialBytes() },
    new Date(START),
  );
  const fixture = await readFile(
    new URL("./fixtures/task-run-trace-export.json", import.meta.url),
    "utf8",
  );
  assert.equal(result.text, fixture);
  assert.equal(result.fileName, "Orvlet-task-run-2025-10-09.otlp.json");
  assert.equal(result.redactions, 0);
  assert.deepEqual(result.coverage, {
    status: "complete",
    turnSpansExpected: 1,
    turnSpansObserved: 1,
    turnSpansMissing: 0,
    modelRequestSpansExpected: 1,
    modelRequestSpansObserved: 1,
    modelRequestSpansMissing: 0,
    modelRequestDebugAvailable: true,
    modelRequestRoundsSkipped: 0,
    toolSpansExpected: 1,
    toolSpansObserved: 1,
    toolSpansMissing: 0,
  });

  const document = JSON.parse(result.text) as {
    resourceSpans: Array<{
      resource: { attributes: Array<{ key: string; value: Record<string, unknown> }> };
      scopeSpans: Array<{ scope: { name: string }; spans: Array<Record<string, unknown>> }>;
    }>;
  };
  const resource = document.resourceSpans[0]!;
  assert.equal(resource.scopeSpans[0]!.scope.name, "orvlet.task-run-trace");
  const spans = resource.scopeSpans[0]!.spans;
  assert.equal(spans.length, 3);
  const ids = new Set<string>();
  for (const span of spans) {
    assert.match(String(span.traceId), /^[0-9a-f]{32}$/u);
    assert.match(String(span.spanId), /^[0-9a-f]{16}$/u);
    assert.ok(!ids.has(String(span.spanId)));
    ids.add(String(span.spanId));
    assert.match(String(span.startTimeUnixNano), /^\d+$/u);
    assert.match(String(span.endTimeUnixNano), /^\d+$/u);
    assert.equal(span.kind, 1);
  }
  const turnSpan = spans.find((span) => span.name === "Orvlet task turn")!;
  const requestSpan = spans.find((span) => span.name === "Orvlet model request")!;
  const toolSpan = spans.find((span) => span.name === "Orvlet tool Edit")!;
  assert.equal(turnSpan.startTimeUnixNano, "1760000000000000000");
  assert.equal(turnSpan.endTimeUnixNano, "1760000002000000000");
  assert.equal(requestSpan.startTimeUnixNano, "1760000000700000000");
  assert.equal(requestSpan.endTimeUnixNano, "1760000001500000000");
  assert.equal(requestSpan.parentSpanId, turnSpan.spanId);
  assert.equal(toolSpan.startTimeUnixNano, "1760000001600000000");
  assert.equal(toolSpan.endTimeUnixNano, "1760000001900000000");
  assert.equal(toolSpan.parentSpanId, turnSpan.spanId);
  assert.equal((turnSpan.status as { code: number }).code, 1);
  assert.equal((requestSpan.status as { code: number }).code, 1);
  assert.equal((toolSpan.status as { code: number }).code, 1);
  assert.equal(
    resource.resource.attributes.find((item) => item.key === "orvlet.trace.coverage.status")?.value
      .stringValue,
    "complete",
  );
});

test("redacts names and excludes all conversation, tool payload, and source identifiers", () => {
  const secret = "sk-proj-abcdefghijklmnop";
  const privateText = conversationRowSchema.parse({
    rowId: 3,
    turnId: TURN_ID,
    createdAt: START,
    createdAtSeq: 3,
    kind: "userInput",
    origin: "realUser",
    text: `private prompt ${secret}`,
  }) as ConversationRow;
  const result = buildTaskRunTraceExport(
    {
      rows: [turn(), privateText, tool({ toolName: `MCP ${secret}` })],
      debug: debug(),
      randomBytes: sequentialBytes(),
    },
    new Date(START),
  );
  assert.ok(result.redactions > 0);
  assert.match(result.text, /\[REDACTED\]/u);
  for (const value of [
    secret,
    "private prompt",
    "private file path",
    TURN_ID,
    REQUEST_ID,
    TOOL_CALL_ID,
    "private-event-identifier",
    "private-task-identifier",
  ]) {
    assert.doesNotMatch(
      result.text,
      new RegExp(value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
    );
  }
  assert.doesNotMatch(result.text, /file_path|inputText|output|baseURL|requestHeaders/u);
});

test("omits spans when persisted turn/tool times or observed request timing are missing", () => {
  const runningTurn = turn({ state: "running", endedAt: undefined });
  const untimedTool = tool({ endedAt: undefined });
  const untimedRound = requestRound({ timing: { firstEventMs: 40 }, recordedAt: START + 1_500 });
  const result = buildTaskRunTraceExport(
    {
      rows: [runningTurn, untimedTool],
      debug: debug([untimedRound]),
      randomBytes: sequentialBytes(),
    },
    new Date(START),
  );
  const spans = (
    JSON.parse(result.text) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }> }
  ).resourceSpans[0]!.scopeSpans[0]!.spans;
  assert.equal(spans.length, 0);
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.coverage.turnSpansMissing, 1);
  assert.equal(result.coverage.modelRequestSpansMissing, 1);
  assert.equal(result.coverage.modelRequestRoundsSkipped, 1);
  assert.equal(result.coverage.toolSpansMissing, 1);
});

test("records unknown request-debug coverage instead of asserting no requests", () => {
  const result = buildTaskRunTraceExport({
    rows: [turn(), tool()],
    debug: null,
    randomBytes: sequentialBytes(),
  });
  assert.equal(result.coverage.status, "unknown");
  assert.equal(result.coverage.modelRequestSpansExpected, 1);
  assert.equal(result.coverage.modelRequestSpansObserved, 0);
  assert.equal(result.coverage.modelRequestSpansMissing, null);
  assert.equal(result.coverage.modelRequestDebugAvailable, false);
  assert.match(
    taskRunTraceCoverageText(result.coverage),
    /1 model request span expected; observed timing is unavailable/u,
  );
  const document = JSON.parse(result.text) as {
    resourceSpans: Array<{
      resource: { attributes: Array<{ key: string; value: Record<string, unknown> }> };
    }>;
  };
  assert.equal(
    document.resourceSpans[0]!.resource.attributes.find(
      (item) => item.key === "orvlet.trace.coverage.model_request_spans_missing",
    )?.value.stringValue,
    "unknown",
  );
});

test("marks failed turn and tool spans as errors in OTLP status enums", () => {
  const result = buildTaskRunTraceExport(
    {
      rows: [turn({ state: "failed" }), tool({ status: "error" })],
      debug: debug(),
      randomBytes: sequentialBytes(),
    },
    new Date(START),
  );
  const spans = (
    JSON.parse(result.text) as {
      resourceSpans: Array<{
        scopeSpans: Array<{ spans: Array<{ name: string; status: { code: number } }> }>;
      }>;
    }
  ).resourceSpans[0]!.scopeSpans[0]!.spans;
  assert.equal(spans.find((span) => span.name === "Orvlet task turn")?.status.code, 2);
  assert.equal(spans.find((span) => span.name === "Orvlet tool Edit")?.status.code, 2);
});
