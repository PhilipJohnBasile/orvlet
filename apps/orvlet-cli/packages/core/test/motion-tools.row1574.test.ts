// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/motion-tools.row1574.test.ts
// CreateMotion / EditMotion / ReadMotion (specs/editable-motion.md, "Agent tools") against a fake
// MotionPort: registration, request mapping, validation before the Host, and model-visible text.
import assert from "node:assert/strict";
import test from "node:test";
import { MotionToolOutputSchema, MotionUnavailableError, type MotionPort } from "@orvlet/contracts";
import type { OrvletMotionOperation, OrvletMotionResponse } from "@orvlet/shared";
import {
  createMotionToolEntry,
  editMotionToolEntry,
  formatMotionModelContent,
  readMotionToolEntry,
} from "../src/tool/handlers/motion.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

const DOCUMENT: Extract<OrvletMotionResponse, { document: unknown }> = {
  ok: true,
  document: {
    docId: "m0123",
    title: "Revenue",
    versionHash: HASH_A,
    headHash: HASH_A,
    durationMs: 6000,
    width: 640,
    height: 360,
    fps: 15,
    versions: 1,
    created: true,
    scenes: [
      { id: "scene-1", name: "Intro", startMs: 0, durationMs: 3000, elements: [{ id: "s1-heading", type: "text", text: "Revenue grew" }] },
      { id: "scene-2", name: "Data", startMs: 3000, durationMs: 3000, elements: [{ id: "s2-chart", type: "chart", points: [{ label: "Q1", value: 12 }] }] },
    ],
  },
};

function fakePort(responses: OrvletMotionResponse[], calls: { toolCallId: string; operation: OrvletMotionOperation }[]): MotionPort {
  return {
    async request(input) {
      calls.push({ toolCallId: input.toolCallId, operation: input.operation });
      const next = responses.shift();
      if (!next) throw new Error("no response queued");
      return next;
    },
  };
}

function context(port?: MotionPort): ToolExecutionContext {
  return {
    toolCallId: "call_7",
    traceId: "trace",
    sessionId: "sess_1",
    abortSignal: new AbortController().signal,
    workingDirectory: "/w",
    workspaceRoot: "/w",
    ...(port ? { motionPort: port } : {}),
  } as unknown as ToolExecutionContext;
}

function names(options: { includeMotion?: boolean }): string[] {
  const out: string[] = [];
  registerBuiltInTools({ register: (entry: ToolEntry) => out.push(entry.metadata.name) }, options);
  return out;
}

test("motion tools are registered only with a motion port", () => {
  assert.ok(names({ includeMotion: true }).includes("CreateMotion"));
  assert.ok(names({ includeMotion: true }).includes("EditMotion"));
  assert.ok(names({ includeMotion: true }).includes("ReadMotion"));
  assert.ok(!names({}).some((name) => name.endsWith("Motion")));
  assert.equal(createMotionToolEntry.metadata.sideEffectScope, "session");
  assert.equal(readMotionToolEntry.metadata.readOnly, true);
});

test("CreateMotion sends the outline with the tool call id and reports the ids", async () => {
  const calls: { toolCallId: string; operation: OrvletMotionOperation }[] = [];
  const outline = { title: "Revenue", scenes: [{ name: "Intro", heading: "Revenue grew" }] };
  const output = MotionToolOutputSchema.parse(await createMotionToolEntry.handler(outline, context(fakePort([DOCUMENT], calls))));
  assert.equal(output.status, "success");
  assert.deepEqual(calls, [{ toolCallId: "call_7", operation: { kind: "create", outline } }]);
  const text = String(formatMotionModelContent(output));
  assert.match(text, /docId m0123, versionHash a{64} \(current\)/u);
  assert.match(text, /s1-heading text: "Revenue grew"/u);
  assert.match(text, /s2-chart chart: Q1=12/u);
  assert.match(text, /\/design → Animations/u);
  assert.ok(text.includes(`{"docId":"m0123","baseVersionHash":"${HASH_A}","operations":[...]}`));
});

test("invalid outlines and operations are refused before the Host is asked", async () => {
  const calls: { toolCallId: string; operation: OrvletMotionOperation }[] = [];
  const port = fakePort([], calls);
  const empty = MotionToolOutputSchema.parse(await createMotionToolEntry.handler({ title: "x", scenes: [{ name: "a" }] }, context(port)));
  assert.equal(empty.status, "refused");
  assert.match(empty.error ?? "", /heading, a text or a chart/u);
  const badOp = MotionToolOutputSchema.parse(
    await editMotionToolEntry.handler({ docId: "m0123", baseVersionHash: HASH_A, operations: [{ op: "setText", elementId: "s1-heading" }] }, context(port)),
  );
  assert.equal(badOp.status, "refused");
  assert.equal(calls.length, 0);
});

test("a stale edit reports the current head; ReadMotion lists or reads", async () => {
  const calls: { toolCallId: string; operation: OrvletMotionOperation }[] = [];
  const port = fakePort(
    [
      { ok: false, code: "stale", errorMessage: "Motion edit is stale: it was made on a version that is no longer current.", headHash: HASH_B },
      { ok: true, documents: [{ docId: "m0123", title: "Revenue", headHash: HASH_B, durationMs: 6000 }] },
    ],
    calls,
  );
  const stale = MotionToolOutputSchema.parse(
    await editMotionToolEntry.handler({ docId: "m0123", baseVersionHash: HASH_A, operations: [{ op: "setText", elementId: "s1-heading", text: "New" }] }, context(port)),
  );
  assert.equal(stale.status, "refused");
  assert.match(String(formatMotionModelContent(stale)), new RegExp(`current versionHash is ${HASH_B}; call ReadMotion`, "u"));
  const listed = MotionToolOutputSchema.parse(await readMotionToolEntry.handler({}, context(port)));
  assert.match(String(formatMotionModelContent(listed)), /m0123: "Revenue", 6\.0 s/u);
  assert.deepEqual(calls.map((call) => call.operation.kind), ["edit", "list"]);
});

test("without a port, or on an older Host, the tools say editable motion is unavailable", async () => {
  const none = MotionToolOutputSchema.parse(await readMotionToolEntry.handler({}, context()));
  assert.equal(none.status, "unavailable");
  const older: MotionPort = { request: async () => { throw new MotionUnavailableError(); } };
  const out = MotionToolOutputSchema.parse(await readMotionToolEntry.handler({ docId: "m0123" }, context(older)));
  assert.equal(out.status, "unavailable");
});
