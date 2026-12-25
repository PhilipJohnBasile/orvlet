// Run: pnpm exec tsx --test tests/task-run-trace-export-real-agent.row848.test.ts
// (needs the built apps/orvlet-cli packages; see specs/task-run-trace-export.md, "Verification").
// A real protocol-agent turn with one tool call against a scripted OpenAI-compatible model on
// 127.0.0.1 produces the persisted conversation rows and the agent's live `session/debug` snapshot.
// The shipped exporter turns them into an OTLP/JSON trace; the file is saved to disk, read back by a
// separate Node process with every outbound socket refused, and no collector connection is made.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { sessionDebugSnapshotSchema } from "../packages/shared/src/index.ts";
import { conversationRowSchema, type ConversationRow } from "../packages/shared/src/orvlet-protocol-v4/index.ts";
import {
  startProtocolAgent,
  type ModelStep,
  type ProtocolAgentHarness,
} from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { buildTaskRunTraceExport } from "../packages/ui/src/lib/taskRunTraceExport.ts";

const run = promisify(execFile);
let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];
let directory: string;
// The real agent's rows and debug snapshot, reused by the socket test.
let realInput: Parameters<typeof buildTaskRunTraceExport>[0] | undefined;

before(async () => {
  harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." }, {
    modelProperties: { promptProfile: "full" },
  });
  directory = await mkdtemp(join(tmpdir(), "orvlet-otlp-row848-"));
});

after(async () => {
  await harness.close();
  await rm(directory, { recursive: true, force: true });
});

async function waitForDebugRounds(sessionId: string, count: number) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await harness.host.call("session/debug", { sessionId });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const snapshot = sessionDebugSnapshotSchema.parse(response.result);
    if (snapshot.rounds.length >= count) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The agent never reported the expected request rounds.");
}

test("a real agent turn with a tool call exports a complete local OTLP trace that replays offline", { timeout: 120_000 }, async () => {
  const ack = await harness.host.command("createSession", null, {
    workspaceId: harness.home.workspace,
    config: { mode: "yolo" },
  });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);

  script.push({ toolCall: { name: "Bash", arguments: { command: "echo trace-export-probe", description: "Probe" } } });
  script.push({ text: "Trace probe finished." });
  const sent = await harness.host.command("sendText", sessionId, { text: "Run the probe and report." });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, "Trace probe finished.");

  const rows = harness.host.rows(sessionId).map((row) => conversationRowSchema.parse(row)) as ConversationRow[];
  const turns = rows.filter((row) => row.kind === "turnHeader");
  const tools = rows.filter((row) => row.kind === "toolCall");
  assert.equal(turns.length, 1, JSON.stringify(rows.map((row) => row.kind)));
  assert.ok(tools.length >= 1, "the turn recorded its tool call");

  const debug = await waitForDebugRounds(sessionId, 2);
  realInput = { rows, debug };
  const exported = buildTaskRunTraceExport({ rows, debug });

  assert.equal(exported.coverage.status, "complete", JSON.stringify(exported.coverage));
  assert.equal(exported.coverage.turnSpansObserved, 1);
  assert.equal(exported.coverage.modelRequestSpansObserved, exported.coverage.modelRequestSpansExpected);
  assert.ok(exported.coverage.modelRequestSpansObserved >= 2, "tool round and final answer round");
  assert.equal(exported.coverage.toolSpansObserved, tools.length);
  assert.equal(exported.coverage.modelRequestRoundsSkipped, 0);

  // Restart boundary: write the exact bytes, then read them in a fresh process that cannot connect.
  const file = join(directory, exported.fileName);
  await writeFile(file, exported.text, { mode: 0o600 });
  const reader = join(directory, "replay.mjs");
  await writeFile(
    reader,
    `import net from "node:net";
import { readFile } from "node:fs/promises";
let attempts = 0;
net.Socket.prototype.connect = function () { attempts += 1; throw new Error("network refused"); };
const text = await readFile(process.argv[2], "utf8");
const trace = JSON.parse(text);
const spans = trace.resourceSpans[0].scopeSpans[0].spans;
const ids = new Set(spans.map((span) => span.spanId));
const orphan = spans.filter((span) => span.parentSpanId && !ids.has(span.parentSpanId)).length;
const kinds = {};
for (const span of spans) {
  const type = span.attributes.find((a) => a.key === "orvlet.span.type").value.stringValue;
  kinds[type] = (kinds[type] ?? 0) + 1;
}
const coverage = trace.resourceSpans[0].resource.attributes.find((a) => a.key === "orvlet.trace.coverage.status").value.stringValue;
console.log(JSON.stringify({ pid: process.pid, bytes: Buffer.byteLength(text), spans: spans.length, orphan, kinds, coverage, attempts }));
`,
  );
  const replay = await run(process.execPath, [reader, file]);
  const result = JSON.parse(replay.stdout) as {
    pid: number;
    bytes: number;
    spans: number;
    orphan: number;
    kinds: Record<string, number>;
    coverage: string;
    attempts: number;
  };
  assert.notEqual(result.pid, process.pid, "replayed in a separate process");
  assert.equal(result.bytes, Buffer.byteLength(exported.text));
  assert.equal(result.orphan, 0);
  assert.equal(result.attempts, 0);
  assert.equal(result.coverage, "complete");
  assert.equal(result.kinds.turn, 1);
  assert.ok((result.kinds.model_request ?? 0) >= 2);
  assert.ok((result.kinds.tool_call ?? 0) >= 1);
  assert.equal(await readFile(file, "utf8"), exported.text);
});

test("building and saving the real agent's trace opens no socket of its own", { timeout: 60_000 }, async () => {
  assert.ok(realInput, "the real agent turn ran first");
  const original = net.Socket.prototype.connect;
  let attempts = 0;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    attempts += 1;
    return (original as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
  try {
    const exported = buildTaskRunTraceExport(realInput);
    const file = join(directory, "offline.otlp.json");
    await writeFile(file, exported.text, { mode: 0o600 });
    assert.equal(await readFile(file, "utf8"), exported.text);
    assert.equal(attempts, 0);
    assert.equal(exported.coverage.status, "complete");
    assert.ok(exported.coverage.modelRequestSpansObserved >= 2 && exported.coverage.toolSpansObserved >= 1);
  } finally {
    net.Socket.prototype.connect = original;
  }
});
