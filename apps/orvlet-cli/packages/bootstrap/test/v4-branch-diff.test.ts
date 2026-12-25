// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-branch-diff.test.ts
// Branch diff (specs/conversation-branch-diff.md) over persisted sessions of the real protocol
// agent (fake desktop Host, scripted model on 127.0.0.1): fork the first answer, continue the
// fork, then diff session/messages of both conversations with the desktop's diff model.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { OrvletMessageWithParts } from "@orvlet/shared";
import { diffBranches, transcriptEntries } from "../../../../../packages/ui/src/v4/branchDiffModel.ts";
import { startProtocolAgent, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;

function token(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
  const user = messages.filter((message) => message.role === "user").at(-1);
  const content = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
  return /\[\[(\w+)\]\]/u.exec(content)?.[1] ?? "unknown";
}

before(async () => {
  harness = await startProtocolAgent((body) => ({ text: `Answer ${token(body)}` }));
});

after(async () => {
  await harness.close();
});

async function ask(sessionId: string, value: string) {
  const sent = await harness.host.command("sendText", sessionId, { text: `Question [[${value}]]` });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, `Answer ${value}`);
}

async function messages(sessionId: string): Promise<OrvletMessageWithParts[]> {
  const response = await harness.host.call("session/messages", { sessionId });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return (response.result as { messages: OrvletMessageWithParts[] }).messages;
}

test("a fork and its origin diff into the shared first turn and two divergent second turns", { timeout: 60_000 }, async () => {
  const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  await ask(sessionId, "ONE");
  await ask(sessionId, "TWO");
  const firstAnswer = harness.host.rows(sessionId).find((row) => row.kind === "assistantText" && row.text === "Answer ONE")!;
  const forkAck = await harness.host.command(
    "forkAssistant",
    sessionId,
    { target: { rowId: firstAnswer.rowId, entityId: firstAnswer.entityId } },
    harness.host.casBase(sessionId),
  );
  assert.equal(forkAck.status, "accepted", JSON.stringify(forkAck));
  const forked = (forkAck.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(forked);
  await harness.host.waitFor(() => harness.host.rows(forked).some((row) => row.text === "Answer ONE"), 10_000, "the fork");
  await ask(forked, "BRANCH");

  const left = transcriptEntries(await messages(sessionId));
  const right = transcriptEntries(await messages(forked));
  // The fork notice and hidden reminders are not part of the entries.
  assert.deepEqual(left.map((entry) => entry.text), ["Question [[ONE]]", "Answer ONE", "Question [[TWO]]", "Answer TWO"]);
  assert.deepEqual(right.map((entry) => entry.text), ["Question [[ONE]]", "Answer ONE", "Question [[BRANCH]]", "Answer BRANCH"]);
  const diff = diffBranches(left, right);
  assert.deepEqual(diff.sharedPrefix.map((entry) => entry.text), ["Question [[ONE]]", "Answer ONE"]);
  assert.deepEqual(
    diff.rows.map((row) => (row.kind === "changed" ? [row.left?.text, row.right?.text] : ["shared", row.entry.text])),
    [
      ["Question [[TWO]]", "Question [[BRANCH]]"],
      ["Answer TWO", "Answer BRANCH"],
    ],
  );
  assert.deepEqual([diff.shared, diff.leftOnly, diff.rightOnly], [2, 2, 2]);

  // The checkpoint tree names the fork, which is where the dialog's Compare button comes from.
  const tree = await harness.host.call("v4/conversation/checkpoints", { sessionId });
  const forks = ((tree.result as { items?: Array<{ kind: string; sessionId?: string }> }).items ?? []).filter((item) => item.kind === "fork");
  assert.deepEqual(forks.map((item) => item.sessionId), [forked]);
});
