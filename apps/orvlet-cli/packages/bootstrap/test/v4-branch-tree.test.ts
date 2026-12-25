// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-branch-tree.test.ts
// Branch tree explorer (specs/tree-of-thought-explorer.md) over the real protocol agent (fake
// desktop Host, scripted model on 127.0.0.1): a task with two turns, a fork of its first answer that
// continues, a fork of that fork, and a conversation restore in the first task. The tree built by the
// desktop's model from the real `v4/conversation/checkpoints` answers, starting from the deepest
// fork, has the three tasks in the right shape and the undone turn under the turn it split from.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { V4ConversationCheckpointsResult } from "@orvlet/shared/orvlet-protocol-v4";
import { flattenBranchTree, loadBranchTree } from "../../../../../packages/ui/src/v4/branchTreeModel.ts";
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

async function fork(sessionId: string, answer: string): Promise<string> {
  const row = harness.host.rows(sessionId).find((candidate) => candidate.kind === "assistantText" && candidate.text === answer)!;
  const ack = await harness.host.command("forkAssistant", sessionId, { target: { rowId: row.rowId, entityId: row.entityId } }, harness.host.casBase(sessionId));
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const forked = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(forked);
  await harness.host.waitFor(() => harness.host.rows(forked).some((candidate) => candidate.text === answer), 10_000, "the fork");
  return forked;
}

async function checkpoints(sessionId: string): Promise<V4ConversationCheckpointsResult> {
  const response = await harness.host.call("v4/conversation/checkpoints", { sessionId });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as V4ConversationCheckpointsResult;
}

test("the fork family and an undone turn form one tree, whichever task it is opened from", { timeout: 90_000 }, async () => {
  const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
  const root = (created.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(root);
  await ask(root, "ONE");
  await ask(root, "TWO");
  const child = await fork(root, "Answer ONE");
  await ask(child, "BRANCH");
  const grandchild = await fork(child, "Answer BRANCH");
  await ask(grandchild, "DEEPER");

  // Undo the root's second turn: a conversation restore to the end of turn 1.
  const before = await checkpoints(root);
  const firstTurn = before.items.find((item) => item.kind === "turn" && item.turnIndex === 1);
  assert.ok(firstTurn, JSON.stringify(before.items));
  const restored = await harness.host.command("restoreCheckpoint", root, { checkpointId: firstTurn.id, mode: "conversation" }, harness.host.casBase(root));
  assert.equal(restored.status, "accepted", JSON.stringify(restored));

  const calls: string[] = [];
  const tree = await loadBranchTree({
    sessionId: grandchild,
    title: "Deepest fork",
    load: (sessionId) => {
      calls.push(sessionId);
      return checkpoints(sessionId);
    },
  });
  assert.equal(tree.root.sessionId, root, "the walk goes up to the task the family started from");
  assert.equal(new Set(calls).size, calls.length, "each session is read once");
  assert.deepEqual(tree.root.children.map((node) => node.sessionId), [child]);
  assert.deepEqual(tree.root.children[0]!.children.map((node) => node.sessionId), [grandchild]);
  assert.equal(tree.truncated, false);

  // The root's active branch is turn 1; turn 2 ("TWO") is an undone branch under it.
  assert.deepEqual(tree.root.turns.map((turn) => turn.preview), ["Question [[ONE]]"]);
  const undone = tree.root.turns[0]!.undone;
  assert.equal(undone.length, 1);
  assert.deepEqual(undone[0]!.undoneTurns.map((turn) => turn.preview), ["Question [[TWO]]"]);
  // The deepest fork's turns carry the shared history and its own continuation.
  const deepest = tree.root.children[0]!.children[0]!;
  assert.ok(deepest.turns.some((turn) => turn.preview === "Question [[DEEPER]]"), JSON.stringify(deepest.turns));
  assert.equal(typeof deepest.forkedAt, "number");

  const rows = flattenBranchTree(tree, new Set());
  assert.deepEqual(rows.map((row) => [row.node.sessionId, row.level]), [
    [root, 1],
    [child, 2],
    [grandchild, 3],
  ]);
});
