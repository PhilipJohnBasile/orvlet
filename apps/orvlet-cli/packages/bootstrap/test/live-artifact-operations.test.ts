// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/live-artifact-operations.test.ts
// Live artifact protocol operations (specs/live-artifacts.md): calls start in the background under
// an `artifact_` id, carry the per-artifact rule flag, report once through callResult and only to
// their own session; bad params and unknown sessions are refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  callLiveArtifactTool,
  readLiveArtifactCallResult,
} from "../src/orvlet-protocol/live-artifacts/live-artifact-operations.js";

function createContext(execute: (input: Record<string, unknown>) => Promise<Record<string, unknown>>) {
  const app = { runtime: { executeLiveArtifactToolCall: execute } };
  return { sessions: new Map([["sess-1", { app }]]), deps: {} } as never;
}

test("a page tool call starts in the background and reports once to its session", async () => {
  let release: (value: Record<string, unknown>) => void = () => {};
  const seen: Array<Record<string, unknown>> = [];
  const context = createContext((input) => {
    seen.push(input);
    return new Promise((resolve) => (release = resolve));
  });
  const started = callLiveArtifactTool(context, {
    sessionId: "sess-1",
    toolName: "Read",
    arguments: { file_path: "a.txt" },
    artifactTitle: "counter.html",
  });
  assert.match(started.callId, /^artifact_/);
  assert.equal(seen[0]?.toolCallId, started.callId);
  assert.equal(seen[0]?.allowedByArtifactRule, false, "no rule unless the host says so");
  assert.deepEqual(readLiveArtifactCallResult(context, { sessionId: "sess-1", callId: started.callId }), { status: "pending" });
  assert.deepEqual(readLiveArtifactCallResult(context, { sessionId: "sess-2", callId: started.callId }), { status: "unknown" });
  release({ content: [{ type: "text", text: "hello" }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(readLiveArtifactCallResult(context, { sessionId: "sess-1", callId: started.callId }), {
    status: "done",
    result: { content: [{ type: "text", text: "hello" }] },
  });
  assert.deepEqual(readLiveArtifactCallResult(context, { sessionId: "sess-1", callId: started.callId }), { status: "unknown" });
});

test("failures become error results; bad params and unknown sessions are refused", async () => {
  const context = createContext(async () => Promise.reject(new Error("Permission denied")));
  const started = callLiveArtifactTool(context, {
    sessionId: "sess-1",
    toolName: "Read",
    arguments: {},
    artifactTitle: "page",
    allowedByArtifactRule: true,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(readLiveArtifactCallResult(context, { sessionId: "sess-1", callId: started.callId }), {
    status: "done",
    result: { content: [{ type: "text", text: "Permission denied" }], isError: true },
  });
  assert.throws(() => callLiveArtifactTool(context, { sessionId: "sess-1", toolName: "../x", arguments: {}, artifactTitle: "p" }));
  assert.throws(() => callLiveArtifactTool(context, { sessionId: "sess-1", toolName: "Read", arguments: {}, artifactTitle: "p", extra: 1 }));
  assert.throws(() => callLiveArtifactTool(context, { sessionId: "nope", toolName: "Read", arguments: {}, artifactTitle: "p" }));
  assert.throws(() => readLiveArtifactCallResult(context, { sessionId: "sess-1", callId: "mcpapp_1" }));
});
