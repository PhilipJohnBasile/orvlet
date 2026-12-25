// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-edit-earlier-prompt-files.test.ts
// Editing an earlier prompt with "reset conversation and files" (specs/conversation-actions.md,
// "Edit a sent prompt"), through the real protocol agent (fake desktop Host, scripted model on
// 127.0.0.1, isolated home): the files the edited turn and every later turn wrote return to how
// they were before the edited prompt, the later turns are dropped, and the rewritten prompt runs.
// Editing an earlier prompt is refused while a turn runs.
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { startProtocolAgent, requestText, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];
let hold: Promise<void> | null = null;

before(async () => {
  harness = await startProtocolAgent(async () => {
    if (hold) await hold;
    return script.shift() ?? { text: "Done." };
  });
});

after(async () => {
  await harness.close();
});

async function newSession(): Promise<string> {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  return sessionId;
}

async function turn(sessionId: string, text: string, steps: ModelStep[], answer: string): Promise<void> {
  script.push(...steps, { text: answer });
  const sent = await harness.host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, answer);
}

const exists = (path: string) => access(path).then(() => true, () => false);
const texts = (sessionId: string) =>
  harness.host
    .rows(sessionId)
    .filter((row) => row.kind === "userInput" || row.kind === "assistantText")
    .map((row) => String(row.text));
const userRow = (sessionId: string, text: string) =>
  harness.host.rows(sessionId).find((row) => row.kind === "userInput" && String(row.text) === text)!;

test("editing an earlier prompt with files undoes that turn's and every later turn's file changes", { timeout: 90_000 }, async () => {
  const sessionId = await newSession();
  const notes = join(harness.home.workspace, "edit-notes.txt");
  const todo = join(harness.home.workspace, "edit-todo.txt");
  await turn(sessionId, "Plan first", [], "Planned.");
  await turn(sessionId, "Create notes", [{ toolCall: { name: "Write", arguments: { file_path: notes, content: "one\n" } } }], "Notes created.");
  await turn(
    sessionId,
    "Update notes and add a todo",
    [
      { toolCall: { name: "Read", arguments: { file_path: notes } } },
      { toolCall: { name: "Edit", arguments: { file_path: notes, old_string: "one", new_string: "ONE" } } },
      { toolCall: { name: "Write", arguments: { file_path: todo, content: "task\n" } } },
    ],
    "Updated.",
  );
  assert.equal(await readFile(notes, "utf8"), "ONE\n");
  assert.equal(await exists(todo), true);
  await harness.host.waitFor(
    () => harness.host.rows(sessionId).filter((row) => row.kind === "turnHeader" && row.fileChanges).length === 2,
    10_000,
    "file changes on the two writing turns",
  );

  const target = userRow(sessionId, "Create notes");
  assert.equal((target.actions as { canEdit?: boolean } | undefined)?.canEdit, true);
  script.push({ text: "Rewritten." });
  const ack = await harness.host.command(
    "editUserQuery",
    sessionId,
    { target: { rowId: target.rowId, entityId: target.entityId }, newText: "Only plan, do not write", workspaceMode: "rewind" },
    harness.host.casBase(sessionId),
  );
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  assert.notEqual((ack.result as { disposition?: string } | undefined)?.disposition, "blocked", JSON.stringify(ack));
  await harness.host.waitForAnswer(sessionId, "Rewritten.");

  // Both files were created after the edited prompt, so neither exists any more.
  assert.equal(await exists(notes), false, "the edited turn's new file is removed");
  assert.equal(await exists(todo), false, "the later turn's new file is removed too");
  assert.deepEqual(texts(sessionId), ["Plan first", "Planned.", "Only plan, do not write", "Rewritten."]);
  const sent = requestText(harness.model.turnRequests.at(-1)!);
  assert.doesNotMatch(sent, /Create notes|Update notes/u);
});

test("an earlier prompt is not editable while a turn runs", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  await turn(sessionId, "Earlier question", [], "Earlier answer.");
  let release!: () => void;
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  script.push({ text: "Slow answer." });
  const sent = await harness.host.command("sendText", sessionId, { text: "Slow question" });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  try {
    await harness.host.waitFor(() => harness.host.control(sessionId)?.phase === "running", 10_000, "the turn runs");
    const earlier = userRow(sessionId, "Earlier question");
    await harness.host.waitFor(
      () => (userRow(sessionId, "Earlier question").actions as { canEdit?: boolean } | undefined)?.canEdit !== true,
      10_000,
      "Edit withdrawn from the earlier prompt",
    );
    const refused = await harness.host.command(
      "editUserQuery",
      sessionId,
      { target: { rowId: earlier.rowId, entityId: earlier.entityId }, newText: "Changed while running" },
      harness.host.casBase(sessionId),
    );
    assert.notEqual(refused.status, "accepted", JSON.stringify(refused));
  } finally {
    hold = null;
    release();
  }
  await harness.host.waitForAnswer(sessionId, "Slow answer.");
  assert.deepEqual(texts(sessionId), ["Earlier question", "Earlier answer.", "Slow question", "Slow answer."]);
  assert.equal(
    (userRow(sessionId, "Earlier question").actions as { canEdit?: boolean } | undefined)?.canEdit,
    true,
    "Edit returns once the task is idle",
  );
});
