// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/turn-interruption.test.ts
// Pure detection of interrupted turns (specs/interrupted-turns.md, the detection table).
import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import {
  detectTurnInterruption,
  failureDetailFromTurnErrorPayload,
  findUnfinishedBackgroundCommands,
  isNetworkAssistantError,
  lastTurnAnchorMessageId,
  parseTurnInterruptionEntryData,
} from "../src/orvlet-protocol-v4/turn-interruption.ts";

let clock = 1_000;
function user(id: string, text = "Do it"): MessageWithParts {
  clock += 10;
  return {
    info: { id, sessionID: "s", role: "user", time: { created: clock } },
    parts: [{ id: `${id}-p`, sessionID: "s", messageID: id, type: "text", text }],
  } as unknown as MessageWithParts;
}

type ToolState = "pending" | "running" | "completed" | "error" | "cancelled";
function assistant(
  id: string,
  options: {
    completed?: boolean;
    finish?: string;
    error?: { name: string; data?: Record<string, unknown> };
    tools?: Array<{ callId: string; tool: string; state: ToolState; input?: Record<string, unknown> }>;
  } = {},
): MessageWithParts {
  clock += 10;
  const parts = (options.tools ?? []).map((tool) => {
    const time = { start: clock, end: clock + 1 };
    const state =
      tool.state === "pending"
        ? { status: "pending", input: tool.input ?? {}, raw: "" }
        : tool.state === "running"
          ? { status: "running", input: tool.input ?? {}, time: { start: clock } }
          : tool.state === "completed"
            ? { status: "completed", input: tool.input ?? {}, output: "ok", title: "", metadata: {}, time }
            : tool.state === "cancelled"
              ? { status: "error", input: tool.input ?? {}, error: "Stopped", metadata: { cancelled: true }, time }
              : { status: "error", input: tool.input ?? {}, error: "boom", time };
    return { id: `${tool.callId}-p`, sessionID: "s", messageID: id, type: "tool", callID: tool.callId, tool: tool.tool, state };
  });
  return {
    info: {
      id,
      sessionID: "s",
      role: "assistant",
      time: { created: clock, ...(options.completed === false ? {} : { completed: clock + 5 }) },
      ...(options.finish ? { finish: options.finish } : {}),
      ...(options.error ? { error: options.error } : {}),
      parentID: "u",
      mode: "build",
      agent: "orvlet",
      path: { cwd: "/w", root: "/w" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts,
  } as unknown as MessageWithParts;
}

test("a completed turn is not interrupted", () => {
  const messages = [user("u1"), assistant("a1", { finish: "stop" })];
  assert.equal(detectTurnInterruption({ messages }), null);
});

test("no answer yet, or an answer without completion time: ended with a pending model step", () => {
  const waiting = detectTurnInterruption({ messages: [user("u1")] });
  assert.equal(waiting?.reason, "ended");
  assert.equal(waiting?.pendingModelStep, true);
  assert.equal(waiting?.anchorMessageId, "u1");
  const streaming = detectTurnInterruption({ messages: [user("u1"), assistant("a1", { completed: false })] });
  assert.equal(streaming?.reason, "ended");
});

test("pending and running tools have an unknown outcome; completed tools do not", () => {
  const detected = detectTurnInterruption({
    messages: [
      user("u1"),
      assistant("a1", {
        finish: "tool-calls",
        tools: [
          { callId: "c1", tool: "Read", state: "completed" },
          { callId: "c2", tool: "Bash", state: "running", input: { command: "npm install", description: "Install" } },
          { callId: "c3", tool: "Write", state: "pending", input: { file_path: "/w/a.txt" } },
        ],
      }),
    ],
  });
  assert.equal(detected?.reason, "ended");
  assert.equal(detected?.pendingModelStep, false);
  assert.deepEqual(detected?.unknownToolCalls, [
    { toolCallId: "c2", toolName: "Bash", title: "Install" },
    { toolCallId: "c3", toolName: "Write", title: "/w/a.txt" },
  ]);
});

test("tool results stored but the next model request never ran: pending model step", () => {
  const detected = detectTurnInterruption({
    messages: [user("u1"), assistant("a1", { finish: "tool-calls", tools: [{ callId: "c1", tool: "Read", state: "completed" }] })],
  });
  assert.equal(detected?.reason, "ended");
  assert.equal(detected?.pendingModelStep, true);
  assert.deepEqual(detected?.unknownToolCalls, []);
});

test("a turn the user stopped is not interrupted", () => {
  const cancelledTool = [
    user("u1"),
    assistant("a1", { finish: "tool-calls", tools: [{ callId: "c1", tool: "Bash", state: "cancelled" }] }),
  ];
  assert.equal(detectTurnInterruption({ messages: cancelledTool }), null);
  const cancelledModel = [
    user("u1"),
    assistant("a1", { error: { name: "Error", data: { code: "model_request_cancelled" } } }),
  ];
  assert.equal(detectTurnInterruption({ messages: cancelledModel }), null);
});

test("a lost connection is interrupted (network); other failures are not", () => {
  const network = detectTurnInterruption({
    messages: [user("u1"), assistant("a1", { error: { name: "AiSdkModelAdapterError", data: { reason: "network_error", message: "fetch failed" } } })],
  });
  assert.equal(network?.reason, "network");
  const reset = detectTurnInterruption({
    messages: [user("u1"), assistant("a1", { error: { name: "Error", data: { message: "read ECONNRESET" } } })],
  });
  assert.equal(reset?.reason, "network");
  const auth = detectTurnInterruption({
    messages: [user("u1"), assistant("a1", { error: { name: "Error", data: { message: "Unauthorized", statusCode: 401 } } })],
  });
  assert.equal(auth, null);
  assert.equal(isNetworkAssistantError({ name: "Error", data: { statusCode: 500, message: "socket hang up" } } as never), false);
});

test("only the last turn counts: a later turn supersedes an interruption", () => {
  const messages = [user("u1"), assistant("a1", { completed: false }), user("u2"), assistant("a2", { finish: "stop" })];
  assert.equal(detectTurnInterruption({ messages }), null);
  assert.equal(lastTurnAnchorMessageId(messages), "u2");
});

test("a resolution entry hides the interruption; a marker sets its reason", () => {
  const messages = [user("u1"), assistant("a1", { completed: false })];
  assert.equal(
    detectTurnInterruption({ messages, entries: [{ kind: "resolution", anchorMessageId: "u1", resolution: "discarded" }] }),
    null,
  );
  const otherAnchor = detectTurnInterruption({
    messages,
    entries: [{ kind: "resolution", anchorMessageId: "u0", resolution: "resumed" }],
  });
  assert.equal(otherAnchor?.reason, "ended");
  // A turn stopped after a wake looks like Stop in the transcript; the marker makes it Interrupted.
  const stoppedAfterSleep = [
    user("u3"),
    assistant("a3", { error: { name: "Error", data: { code: "model_request_cancelled" } } }),
  ];
  const marked = detectTurnInterruption({
    messages: stoppedAfterSleep,
    entries: [{ kind: "marker", anchorMessageId: "u3", reason: "sleep", resumedAtMs: 5 }],
  });
  assert.equal(marked?.reason, "sleep");
});

test("row 3107: an external agent limit TurnError yields its failure detail; other failures do not", () => {
  const limit = "Row3107 Claude peer: 5-hour limit reached ∙ resets 5pm (America/New_York)";
  assert.equal(failureDetailFromTurnErrorPayload({ error: { type: "unknown_error", code: "agent_error", message: limit } }), limit);
  assert.equal(
    failureDetailFromTurnErrorPayload({ error: { code: "agent_error", message: "Claude Code: Claude AI usage limit reached. Resets Jan 1, 12:00 AM UTC." } }),
    "Claude Code: Claude AI usage limit reached. Resets Jan 1, 12:00 AM UTC.",
  );
  // An ordinary external-agent failure is not a limit.
  assert.equal(failureDetailFromTurnErrorPayload({ error: { code: "agent_error", message: "Claude Code: The turn failed." } }), undefined);
  // The built-in agent's provider rate limit is not captured here (no external-agent code).
  assert.equal(failureDetailFromTurnErrorPayload({ error: { code: "model_rate_limited", message: "Rate limit reached; resets at 5pm." } }), undefined);
  assert.equal(failureDetailFromTurnErrorPayload(null), undefined);
  assert.equal(failureDetailFromTurnErrorPayload({ error: "nope" }), undefined);
  assert.equal(failureDetailFromTurnErrorPayload({ error: { code: "agent_error", message: "   " } }), undefined);
  // The detail is bounded for the snapshot schema.
  const long = failureDetailFromTurnErrorPayload({ error: { code: "agent_error", message: `limit ${"x".repeat(900)}` } });
  assert.equal(long?.length, 500);
});

test("row 3107: a marker's failureDetail is carried into the detected state and validated on read", () => {
  const messages = [user("u1")];
  const detail = "Row3107 Claude peer: 5-hour limit reached ∙ resets 5pm (America/New_York)";
  const entry = parseTurnInterruptionEntryData({ kind: "marker", anchorMessageId: "u1", reason: "ended", failureDetail: detail });
  assert.deepEqual(entry, { kind: "marker", anchorMessageId: "u1", reason: "ended", failureDetail: detail });
  const detected = detectTurnInterruption({ messages, entries: entry ? [entry] : [] });
  assert.equal(detected?.reason, "ended");
  assert.equal(detected?.failureDetail, detail);
  // A blank or non-string detail is dropped, never carried.
  const blank = parseTurnInterruptionEntryData({ kind: "marker", anchorMessageId: "u1", reason: "ended", failureDetail: "  " });
  assert.deepEqual(blank, { kind: "marker", anchorMessageId: "u1", reason: "ended" });
  const wrongType = parseTurnInterruptionEntryData({ kind: "marker", anchorMessageId: "u1", reason: "ended", failureDetail: 42 });
  assert.deepEqual(wrongType, { kind: "marker", anchorMessageId: "u1", reason: "ended" });
  // Without a marker detail the state has none.
  assert.equal(detectTurnInterruption({ messages })?.failureDetail, undefined);
});

test("entry data is validated", () => {
  assert.deepEqual(parseTurnInterruptionEntryData({ kind: "resolution", anchorMessageId: "u1", resolution: "resumed" }), {
    kind: "resolution",
    anchorMessageId: "u1",
    resolution: "resumed",
  });
  assert.equal(parseTurnInterruptionEntryData({ kind: "resolution", anchorMessageId: "u1", resolution: "maybe" }), undefined);
  assert.equal(parseTurnInterruptionEntryData({ kind: "marker", anchorMessageId: "", reason: "sleep" }), undefined);
  assert.equal(parseTurnInterruptionEntryData({ kind: "marker", anchorMessageId: "u1", reason: "power" }), undefined);
  assert.equal(parseTurnInterruptionEntryData(null), undefined);
});

test("background commands are taken from the interrupted turn only, without a completion notice", () => {
  const bg = (callId: string, description: string) => ({ callId, tool: "Bash", state: "completed" as const, input: { command: "sleep 60", description, run_in_background: true } });
  const earlier = [user("u1"), assistant("a1", { tools: [bg("call_old", "Old server")] })];
  const turn = [user("u2"), assistant("a2", { tools: [bg("call_new", "New server"), bg("call_done", "Quick job")] })];
  const notice = user("n1", "<task-notification><tool-use-id>call_done</tool-use-id></task-notification>");
  const messages = [...earlier, ...turn, notice];
  assert.deepEqual(
    findUnfinishedBackgroundCommands(messages, "u2").map((call) => call.toolCallId),
    ["call_new"],
    "the earlier turn's call and the one with a notice are left out",
  );
  assert.deepEqual(
    findUnfinishedBackgroundCommands(messages, "missing").map((call) => call.toolCallId),
    ["call_new", "call_old"],
    "an anchor that is not stored: every background call without a notice is listed",
  );
  // Not before the last rewind or compaction point.
  const rewind = user("r1", "Conversation rewind applied.");
  (rewind.info as { semantics?: unknown }).semantics = {
    origin: "system",
    kind: "rewind_notice",
    uiVisibility: "visible",
    providerVisibility: "visible",
    transcriptVisibility: "visible",
  };
  const rewound = [...earlier, rewind, ...turn];
  assert.deepEqual(
    findUnfinishedBackgroundCommands(rewound, "missing").map((call) => call.toolCallId),
    ["call_done", "call_new"],
    "the call before the rewind is not listed",
  );
  // A background notice that continued the turn is its anchor: the user's prompt before it starts it.
  const runtimeNotice = user("n2", "<task-notification>…</task-notification>");
  (runtimeNotice.info as { semantics?: unknown }).semantics = {
    origin: "agent_runtime",
    kind: "background_notification",
    uiVisibility: "hidden",
    providerVisibility: "visible",
    transcriptVisibility: "hidden",
  };
  const continued = [...earlier, ...turn, runtimeNotice, assistant("a3", { completed: false })];
  assert.deepEqual(
    findUnfinishedBackgroundCommands(continued, "n2").map((call) => call.toolCallId),
    ["call_done", "call_new"],
  );
});
