// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-checkpoint-file-state.test.ts
// (loads the built @orvlet/core and @orvlet/adapters: build them first after changes).
// Row 3408 (specs/trajectory-time-travel-row3408.md): through the real protocol agent with a fake
// desktop Host and a scripted model on 127.0.0.1, every checkpoint of a finished run reports the file
// state at that step, and reading it changes neither the workspace nor the conversation.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];

before(async () => {
  harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." });
});

after(async () => {
  await harness.close();
});

async function turn(sessionId: string, text: string, steps: ModelStep[], answer: string): Promise<void> {
  script.push(...steps, { text: answer });
  const sent = await harness.host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, answer, 30_000);
  await harness.host.waitFor(() => harness.host.control(sessionId)?.phase !== "running", 10_000, "idle");
}

const write = (path: string, content: string): ModelStep => ({
  toolCall: { name: "Write", arguments: { file_path: path, content } },
});

async function fileState(sessionId: string, checkpointId: string): Promise<Record<string, unknown>> {
  const response = await harness.host.call("v4/conversation/checkpointFileState", { sessionId, checkpointId });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Record<string, unknown>;
}

test("each checkpoint of a finished run reports its file state without touching the run", { timeout: 120_000 }, async () => {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const a = join(harness.home.workspace, "a.txt");
  const b = join(harness.home.workspace, "b.txt");
  await turn(sessionId, "Create a.", [write(a, "A-ONE\n")], "Created a.");
  await turn(sessionId, "Change a and add b.", [write(a, "A-TWO\n"), write(b, "B-ONE\n")], "Changed a and added b.");

  const listed = await harness.host.call("v4/conversation/checkpoints", { sessionId });
  assert.equal(listed.error, undefined, JSON.stringify(listed.error));
  const items = (listed.result as { items: Array<{ id: string; kind: string }> }).items;
  const turns = items.filter((item) => item.kind === "turn");
  assert.equal(turns.length, 2, JSON.stringify(items));
  const rowsBefore = harness.host.rows(sessionId).length;

  const files = (state: Record<string, unknown>) =>
    (state.files as Array<{ path: string; content?: string | null }>).map((file) => [file.path, file.content]);
  assert.deepEqual(files(await fileState(sessionId, "start")), [
    ["a.txt", null],
    ["b.txt", null],
  ]);
  assert.deepEqual(files(await fileState(sessionId, turns[0]!.id)), [
    ["a.txt", "A-ONE\n"],
    ["b.txt", null],
  ]);
  assert.deepEqual(files(await fileState(sessionId, turns[1]!.id)), [
    ["a.txt", "A-TWO\n"],
    ["b.txt", "B-ONE\n"],
  ]);
  const steps = items.filter((item) => item.kind === "step");
  for (const step of steps) {
    const state = await fileState(sessionId, step.id);
    assert.equal(state.checkpointId, step.id);
  }

  assert.equal(await readFile(a, "utf8"), "A-TWO\n", "reading a checkpoint does not restore it");
  assert.equal(await readFile(b, "utf8"), "B-ONE\n");
  assert.equal(harness.host.rows(sessionId).length, rowsBefore, "the conversation is unchanged");
  const missing = await harness.host.call("v4/conversation/checkpointFileState", { sessionId, checkpointId: "turn:nope" });
  assert.ok(missing.error, "an unknown checkpoint is an error");
});

test("turn and step checkpoints name the messages whose tool-call rows hold their output", { timeout: 120_000 }, async () => {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const c = join(harness.home.workspace, "c.txt");
  const shell: ModelStep = { toolCall: { name: "Bash", arguments: { command: "printf 'tests passed: 3\\n'" } } };
  await turn(sessionId, "Create c and test.", [write(c, "C\n"), shell], "Created c.");
  const listed = await harness.host.call("v4/conversation/checkpoints", { sessionId });
  const items = (listed.result as { items: Array<{ id: string; kind: string; messageIds?: string[] }> }).items;
  const turnItem = items.find((item) => item.kind === "turn")!;
  const stepItem = items.find((item) => item.kind === "step")!;
  const range = await harness.host.call("v4/conversation/rowsRange", { sessionId, limit: 200 });
  assert.equal(range.error, undefined, JSON.stringify(range.error));
  const tools = (range.result as { rows: Array<{ kind: string; toolName?: string; assistantResponseId?: string; output?: { text: string } }> }).rows
    .filter((row) => row.kind === "toolCall");
  const debug = JSON.stringify({ turn: turnItem.messageIds, step: stepItem.messageIds, tools: tools.map((row) => [row.toolName, row.assistantResponseId]) });
  const ofTurn = tools.filter((row) => row.assistantResponseId && turnItem.messageIds?.includes(row.assistantResponseId));
  assert.deepEqual(ofTurn.map((row) => row.toolName), ["Write", "Bash"], debug);
  assert.match(ofTurn[1]!.output?.text ?? "", /tests passed: 3/u, debug);
  const ofStep = tools.filter((row) => row.assistantResponseId && stepItem.messageIds?.includes(row.assistantResponseId));
  assert.deepEqual(ofStep.map((row) => row.toolName), ["Write"], debug);
});
