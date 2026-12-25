// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-compaction-checkpoints.test.ts
// (loads the built @orvlet/core and @orvlet/adapters: build them first after changes).
// "Before compaction" checkpoints (specs/checkpoints.md) end to end through the real protocol agent
// with a fake desktop Host and a scripted model on 127.0.0.1: a /compact turn is listed as a
// compaction checkpoint, restoring it brings the unsummarized messages back to the model (conversation
// only), and Redo returns to the compacted state.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];
const SUMMARY_PROMPT = "Produce a thorough handoff summary of the conversation";
const SUMMARY_TEXT = "SUMMARY-MARKER: the user read three notes.";

before(async () => {
  harness = await startProtocolAgent((body) => {
    if (requestText(body).includes(SUMMARY_PROMPT)) {
      return { text: `<analysis>Reads.</analysis><summary>${SUMMARY_TEXT}</summary>` };
    }
    return script.shift() ?? { text: "Done." };
  });
  for (let index = 1; index <= 3; index += 1) {
    await writeFile(join(harness.home.workspace, `note-${index}.txt`), `ORIGINAL-NOTE-${index}\n`);
  }
});

after(async () => {
  await harness.close();
});

async function turn(sessionId: string, text: string, steps: ModelStep[], answer: string): Promise<Record<string, unknown>[]> {
  const start = harness.model.turnRequests.length;
  script.push(...steps, { text: answer });
  const sent = await harness.host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, answer, 30_000);
  return harness.model.turnRequests.slice(start).filter((body) => !requestText(body).includes(SUMMARY_PROMPT));
}

function toolResults(body: Record<string, unknown>): string[] {
  return (body.messages as Array<{ role: string; content?: unknown }>)
    .filter((message) => message.role === "tool")
    .map((message) => JSON.stringify(message.content));
}

async function checkpoints(sessionId: string): Promise<Array<Record<string, unknown>>> {
  const response = await harness.host.call("v4/conversation/checkpoints", { sessionId });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return (response.result as { items: Array<Record<string, unknown>> }).items;
}

async function restore(sessionId: string, checkpointId: string): Promise<Record<string, unknown>> {
  const ack = await harness.host.command(
    "restoreCheckpoint",
    sessionId,
    { checkpointId, mode: "conversation" },
    harness.host.casBase(sessionId),
  );
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  return ack.result as Record<string, unknown>;
}

test("a compaction is a checkpoint; restoring it brings back the full conversation, and Redo undoes that", { timeout: 120_000 }, async () => {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  await turn(
    sessionId,
    "Please read notes 1 to 3.",
    [1, 2, 3].map((index) => ({ toolCall: { name: "Read", arguments: { file_path: join(harness.home.workspace, `note-${index}.txt`) } } })),
    "Read three notes.",
  );
  const compacted = await harness.host.command("sendText", sessionId, { text: "/compact" });
  assert.equal(compacted.status, "accepted", JSON.stringify(compacted));
  await harness.host.waitFor(
    () =>
      harness.host
        .rows(sessionId)
        .some((row) => row.kind === "timelineMarker" && (row.marker as { type?: string; status?: string }).type === "compact" && (row.marker as { status?: string }).status === "success"),
    30_000,
    "the compaction",
  );
  await harness.host.waitFor(() => harness.host.control(sessionId)?.phase !== "running", 10_000, "idle");
  const compactedTurn = await turn(sessionId, "Continue after the summary.", [], "Continued.");
  assert.match(requestText(compactedTurn[0]!), /SUMMARY-MARKER/u);
  assert.deepEqual(toolResults(compactedTurn[0]!), [], "the read rounds were summarized away");

  const items = await checkpoints(sessionId);
  const compaction = items.find((item) => item.kind === "compaction");
  assert.ok(compaction, JSON.stringify(items.map((item) => item.kind)));
  assert.equal(compaction.automatic, false);
  assert.equal(compaction.restoresToTurnIndex, 1);
  const previewResponse = await harness.host.call("v4/conversation/checkpointRestorePreview", {
    sessionId,
    checkpointId: compaction.id,
  });
  assert.equal(previewResponse.error, undefined, JSON.stringify(previewResponse.error));
  const preview = previewResponse.result as { modes: Record<string, { available: boolean; reason?: string }> };
  assert.equal(preview.modes.conversation.available, true);
  assert.deepEqual(preview.modes.files, { available: false, reason: "compactionConversationOnly" });
  assert.equal(preview.modes.both.available, false);

  const restored = await restore(sessionId, String(compaction.id));
  assert.equal((restored as { disposition?: string }).disposition, "restored", JSON.stringify(restored));
  const afterRestore = await turn(sessionId, "What did note 2 say?", [], "It said ORIGINAL-NOTE-2.");
  const text = requestText(afterRestore[0]!);
  assert.equal(toolResults(afterRestore[0]!).length, 3, "the unsummarized tool rounds are back");
  assert.ok(toolResults(afterRestore[0]!).some((result) => result.includes("ORIGINAL-NOTE-2")));
  assert.doesNotMatch(text, /SUMMARY-MARKER/u, "no summary before the restored point");
  assert.doesNotMatch(text, /Continue after the summary\./u, "later turns left the conversation");

  const branch = (await checkpoints(sessionId)).find((item) => item.kind === "branch");
  assert.ok(branch, "the replaced state is kept as a branch");
  const redo = await restore(sessionId, String(branch.id));
  assert.equal((redo as { disposition?: string }).disposition, "restored", JSON.stringify(redo));
  const afterRedo = await turn(sessionId, "And now?", [], "Back to the summary.");
  assert.match(requestText(afterRedo[0]!), /SUMMARY-MARKER/u, "Redo brings the compacted state back");
});
