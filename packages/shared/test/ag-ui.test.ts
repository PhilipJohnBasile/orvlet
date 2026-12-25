// AG-UI 1.0 clean-room schema (specs/ag-ui-agents.md): the loopback rule, SSE framing, one valid
// sample per event type plus refusals, and state-delta application. No network.
// Run with: pnpm exec tsx --test packages/shared/test/ag-ui.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  AGUI_EVENT_TYPES,
  AGUI_MAX_FRAME_CHARS,
  applyAguiJsonPatch,
  createAguiSseParser,
  parseAguiEvent,
  validateAguiEndpoint,
  describeAguiEndpoint,
} from "../src/ag-ui/index.js";

// ── The loopback-only rule ────────────────────────────────────────────────────────────────────

test("loopback endpoint addresses are accepted, everything else is refused in English", () => {
  for (const ok of [
    "http://127.0.0.1:8123/agui",
    "https://127.0.0.1/agui",
    "http://localhost:3000",
    "http://127.1:8080", // canonicalised to 127.0.0.1 by the URL parser
    "http://[::1]:8123/agui",
    "http://[0:0:0:0:0:0:0:1]:8123",
  ]) {
    assert.equal(validateAguiEndpoint(ok).ok, true, `${ok} should be accepted`);
  }
  for (const refused of [
    "http://agent.example.com/agui", // public name
    "http://192.168.1.5:8123", // private range
    "http://10.0.0.1:8123",
    "http://0.0.0.0:8123", // bind address, not a destination
    "http://localtest.me/agui", // resolves to loopback but is not a literal
    "http://127.0.0.1.nip.io/agui", // ditto
    "file:///tmp/agent.sock",
    "ws://127.0.0.1:8123",
    "http://user:pass@127.0.0.1:8123", // credentials
    "http:///nohost",
    "not a url",
    "",
  ]) {
    const check = validateAguiEndpoint(refused);
    assert.equal(check.ok, false, `${refused} should be refused`);
    assert.match(check.message, /on this computer|loopback|scheme|user name|valid URL|No AG-UI endpoint/u, check.message);
  }
});

test("endpoints are described without their query string in messages", () => {
  assert.equal(describeAguiEndpoint("http://127.0.0.1:8123/agui?token=secret"), "http://127.0.0.1:8123/agui");
  assert.equal(describeAguiEndpoint("nonsense"), "the configured AG-UI endpoint");
});

// ── SSE framing ───────────────────────────────────────────────────────────────────────────────

function payloads(parser: ReturnType<typeof createAguiSseParser>, chunks: string[]): string[] {
  const out: string[] = [];
  for (const chunk of chunks) {
    for (const frame of parser.push(chunk)) {
      if (frame.kind === "payload") out.push(frame.data);
      else out.push("<oversized>");
    }
  }
  for (const frame of parser.end()) {
    if (frame.kind === "payload") out.push(frame.data);
    else out.push("<oversized>");
  }
  return out;
}

test("SSE frames join multi-line data and ignore comments and other fields", () => {
  const parser = createAguiSseParser();
  const frames = payloads(parser, [
    ": keep-alive\n",
    'event: message\nid: 7\ndata: {"type":"RUN_STARTED","threadId":"t","runId":"r"}\n\n',
    'retry: 1000\ndata: {"type":"TEXT_MESSAGE_CONTENT",\ndata: "messageId":"m","delta":"Hi"}\n\n',
    "data:{\"type\":\"CUSTOM\",\"name\":\"x\",\"value\":1}\r\n\r\n",
    'data: not json\n\n',
    'data: {"type":"STEP_STARTED"',
  ]);
  assert.deepEqual(frames, [
    '{"type":"RUN_STARTED","threadId":"t","runId":"r"}',
    '{"type":"TEXT_MESSAGE_CONTENT",\n"messageId":"m","delta":"Hi"}',
    '{"type":"CUSTOM","name":"x","value":1}',
    "not json",
    '{"type":"STEP_STARTED"', // trailing frame without a blank line is still read
  ]);
});

test("an oversized frame is reported and the parser resyncs at the next boundary", () => {
  const parser = createAguiSseParser();
  const huge = `data: ${"x".repeat(AGUI_MAX_FRAME_CHARS + 100)}\n\n`;
  const frames = payloads(parser, [huge, 'data: {"type":"STEP_STARTED","stepName":"s"}\n\n']);
  assert.equal(frames[0], "<oversized>");
  assert.equal(frames[1], '{"type":"STEP_STARTED","stepName":"s"}');
});

test("frame boundaries split across chunks still parse", () => {
  const parser = createAguiSseParser();
  const frames = payloads(parser, ['data: {"type":"CUST', 'OM","name":"a",', '"value":2}', "\n", "\ndata: done\n\n"]);
  assert.deepEqual(frames, ['{"type":"CUSTOM","name":"a","value":2}', "done"]);
});

// ── Event schema: one valid sample per type, then refusals ────────────────────────────────────

const SAMPLES: Record<string, unknown> = {
  TEXT_MESSAGE_START: { type: "TEXT_MESSAGE_START", messageId: "m1" },
  TEXT_MESSAGE_CONTENT: { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Hello" },
  TEXT_MESSAGE_END: { type: "TEXT_MESSAGE_END", messageId: "m1" },
  TEXT_MESSAGE_CHUNK: { type: "TEXT_MESSAGE_CHUNK", delta: "Hi" },
  TOOL_CALL_START: { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "bash" },
  TOOL_CALL_ARGS: { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: "{}" },
  TOOL_CALL_END: { type: "TOOL_CALL_END", toolCallId: "c1" },
  TOOL_CALL_CHUNK: { type: "TOOL_CALL_CHUNK", toolCallId: "c1", delta: "{}" },
  TOOL_CALL_RESULT: { type: "TOOL_CALL_RESULT", messageId: "tool1", toolCallId: "c1", content: "done" },
  STATE_SNAPSHOT: { type: "STATE_SNAPSHOT", snapshot: { step: 1 } },
  STATE_DELTA: { type: "STATE_DELTA", delta: [{ op: "replace", path: "/step", value: 2 }] },
  MESSAGES_SNAPSHOT: {
    type: "MESSAGES_SNAPSHOT",
    messages: [
      { id: "u1", role: "user", content: "hi" },
      { id: "a1", role: "assistant", content: "hello", toolCalls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }] },
      { id: "t1", role: "tool", content: "done", toolCallId: "c1" },
      { id: "r1", role: "reasoning", content: "thinking" },
      { id: "y1", role: "activity", activityType: "progress", content: { pct: 10 } },
      { id: "d1", role: "developer", content: "instructions" },
      { id: "s1", role: "system", content: "system" },
    ],
  },
  ACTIVITY_SNAPSHOT: { type: "ACTIVITY_SNAPSHOT", messageId: "y1", activityType: "progress", content: { pct: 50 } },
  ACTIVITY_DELTA: { type: "ACTIVITY_DELTA", messageId: "y1", activityType: "progress", patch: [{ op: "add", path: "/pct", value: 75 }] },
  RAW: { type: "RAW", event: { anything: [1, 2] }, source: "provider" },
  CUSTOM: { type: "CUSTOM", name: "ui.action", value: null },
  RUN_STARTED: { type: "RUN_STARTED", threadId: "t1", runId: "r1", protocolVersion: "1.0" },
  RUN_FINISHED: { type: "RUN_FINISHED", threadId: "t1", runId: "r1", usage: [{ inputTokens: 10, outputTokens: 5 }] },
  RUN_ERROR: { type: "RUN_ERROR", message: "it failed" },
  STEP_STARTED: { type: "STEP_STARTED", stepName: "plan" },
  STEP_FINISHED: { type: "STEP_FINISHED", stepName: "plan" },
  REASONING_START: { type: "REASONING_START", messageId: "rs1" },
  REASONING_MESSAGE_START: { type: "REASONING_MESSAGE_START", messageId: "rm1", role: "reasoning" },
  REASONING_MESSAGE_CONTENT: { type: "REASONING_MESSAGE_CONTENT", messageId: "rm1", delta: "considering" },
  REASONING_MESSAGE_END: { type: "REASONING_MESSAGE_END", messageId: "rm1" },
  REASONING_MESSAGE_CHUNK: { type: "REASONING_MESSAGE_CHUNK", delta: "chunk" },
  REASONING_END: { type: "REASONING_END", messageId: "rs1" },
  REASONING_ENCRYPTED_VALUE: { type: "REASONING_ENCRYPTED_VALUE", subtype: "message", entityId: "rm1", encryptedValue: "opaque" },
  SUBAGENT_STARTED: { type: "SUBAGENT_STARTED", subagentRunId: "sg1", name: "helper" },
  SUBAGENT_FINISHED: { type: "SUBAGENT_FINISHED", subagentRunId: "sg1", outcome: { type: "success" } },
  SUBAGENT_ERROR: { type: "SUBAGENT_ERROR", subagentRunId: "sg1", message: "helper failed" },
};

test("every 1.0 event type has a sample and parses", () => {
  assert.deepEqual(
    Object.keys(SAMPLES).sort(),
    [...AGUI_EVENT_TYPES].sort(),
    "one sample per event type, and no sample of an unlisted type",
  );
  for (const type of AGUI_EVENT_TYPES) {
    const parsed = parseAguiEvent(SAMPLES[type]);
    assert.equal(parsed.ok, true, `${type}: ${parsed.problem ?? ""}`);
    assert.equal(parsed.event?.type, type);
  }
});

test("interrupts parse inside the run outcome", () => {
  const parsed = parseAguiEvent({
    type: "RUN_FINISHED",
    threadId: "t1",
    runId: "r1",
    outcome: {
      type: "interrupt",
      interrupts: [{ id: "i1", reason: "approval", message: "Allow the transfer?" }],
    },
  });
  assert.equal(parsed.ok, true, parsed.problem);
  assert.equal(
    parseAguiEvent({ type: "RUN_FINISHED", threadId: "t", runId: "r", outcome: { type: "interrupt", interrupts: [] } }).ok,
    false,
    "an interrupt outcome must carry at least one interrupt",
  );
});

test("malformed events are refused with a problem that never echoes the payload", () => {
  const cases: Array<[unknown, RegExp]> = [
    [[], /not a JSON object/u],
    ["a string", /not a JSON object/u],
    [null, /not a JSON object/u],
    [{ type: "NOT_AN_EVENT" }, /type/u],
    [{ type: "RUN_ERROR" }, /message/u],
    [{ type: "RUN_ERROR", message: 42 }, /message/u],
    [{ type: "STATE_DELTA", delta: "not an array" }, /delta/u],
    [{ type: "STATE_DELTA", delta: [{ op: "nope", path: "/x" }] }, /delta\.0/u],
    [{ type: "STATE_DELTA", delta: [{ op: "add", path: "missing-slash", value: 1 }] }, /pointer/iu],
    [{ type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "x", extra: true }, /extra/u],
    [{ type: "RUN_STARTED", threadId: "t" }, /runId/u],
    [{ type: "RUN_STARTED", threadId: "t", runId: "r", timestamp: 1.5 }, /timestamp/u],
    [{ type: "RUN_STARTED", threadId: "t", runId: "r", subagentRunId: "sg" }, /subagentRunId/u],
    [{ type: "SUBAGENT_ERROR", subagentRunId: "sg" }, /message/u],
    [{ type: "STATE_SNAPSHOT" }, /snapshot/u],
    [{ type: "MESSAGES_SNAPSHOT", messages: [{ id: "u1" }] }, /role/u],
  ];
  for (const [payload, pattern] of cases) {
    const parsed = parseAguiEvent(payload);
    assert.equal(parsed.ok, false, `should refuse ${JSON.stringify(payload)}`);
    assert.match(parsed.problem ?? "", pattern);
  }
  // The problem must not echo payload content back (privacy).
  const privateText = "the private prompt text";
  const parsed = parseAguiEvent({ type: "CUSTOM", name: privateText });
  assert.equal(parsed.ok, false);
  assert.ok(!(parsed.problem ?? "").includes(privateText), parsed.problem);
});

test("timestamps must be JSON-safe integers", () => {
  assert.equal(parseAguiEvent({ type: "STEP_STARTED", stepName: "s", timestamp: 9007199254740992 }).ok, false);
  assert.equal(parseAguiEvent({ type: "STEP_STARTED", stepName: "s", timestamp: -100 }).ok, true);
  assert.equal(parseAguiEvent({ type: "STEP_STARTED", stepName: "s", rawEvent: null }).ok, false);
});

// ── JSON Patch application (STATE_DELTA) ──────────────────────────────────────────────────────

test("a state delta applies to the mirror, atomically", () => {
  const start = { step: 1, tags: ["a"], nested: { done: false } };
  const applied = applyAguiJsonPatch(start, [
    { op: "replace", path: "/step", value: 2 },
    { op: "add", path: "/tags/-", value: "b" },
    { op: "remove", path: "/nested/done" },
    { op: "add", path: "/nested/added", value: null },
    { op: "copy", from: "/step", path: "/copied" },
    { op: "move", from: "/copied", path: "/moved" },
    { op: "test", path: "/moved", value: 2 },
  ]);
  assert.equal(applied.ok, true, applied.ok ? "" : applied.problem);
  assert.deepEqual(applied.ok && applied.state, { step: 2, tags: ["a", "b"], nested: { added: null }, moved: 2 });
  // The input is never mutated (atomic application on a clone).
  assert.deepEqual(start, { step: 1, tags: ["a"], nested: { done: false } });
});

test("a delta that does not apply reports the failing operation and changes nothing", () => {
  const start = { step: 1 };
  const missing = applyAguiJsonPatch(start, [{ op: "replace", path: "/absent", value: 2 }]);
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.problem, /operation 0 \(replace\).*does not exist/u);

  const testFailed = applyAguiJsonPatch(start, [
    { op: "test", path: "/step", value: 99 },
    { op: "remove", path: "/step" },
  ]);
  assert.equal(testFailed.ok, false, "a failed test stops the whole patch");
  assert.deepEqual(start, { step: 1 }, "the earlier failing patch never mutated the input");

  const prefix = applyAguiJsonPatch({ a: { b: 1 } }, [{ op: "move", from: "/a", path: "/a/b" }]);
  assert.equal(prefix.ok, false);
  assert.match(prefix.ok ? "" : prefix.problem, /prefix/u);
});

test("unescaped tildes are not JSON Pointers", () => {
  const result = applyAguiJsonPatch({ a: 1 }, [{ op: "add", path: "/~2", value: 1 }]);
  assert.equal(result.ok, false);
});
