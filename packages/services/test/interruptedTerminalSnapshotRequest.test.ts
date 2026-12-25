// specs/interrupted-terminal-scrollback-v153-row-1230.md: the Host answers the agent's terminal
// receipt request only for the runtime's own workspace, by its workspace key, from the terminal
// owner's redacted, bounded capture.
import assert from "node:assert/strict";
import test from "node:test";
import { orvletInterruptedTerminalSnapshotResponseSchema } from "@orvlet/shared";
import { answerInterruptedTerminalSnapshotRequest } from "../src/orvlet-agent/interruptedTerminalSnapshotRequest.js";
import { captureInterruptedTerminalSnapshot } from "../src/terminal/interruptedTerminalSnapshot-v153-row-1230.js";

const runtime = { workspacePath: "/repo", workspaceIdentity: "remote:ssh:host:/repo" };
const params = (workspace: Record<string, unknown>) => ({ requestId: "r1", sessionId: "s1", workspace });
const own = { ...runtime, workspaceKey: "remote:ssh:host:/repo" };

function terminalOwner() {
  const keys: string[] = [];
  const sources = [
    { terminalId: "a", workspaceKey: "remote:ssh:host:/repo", createdAt: 1, output: { snapshot: () => ({ text: "\u001b[32mok\u001b[0m\r\nTOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\r\n", dropped: false }) } },
    // Same path, different identity: never joined.
    { terminalId: "b", workspaceKey: "/repo", createdAt: 2, output: { snapshot: () => ({ text: "local only\n", dropped: false }) } },
  ];
  return {
    keys,
    snapshot: ({ workspaceKey }: { workspaceKey: string }) => {
      keys.push(workspaceKey);
      return { ok: true as const, snapshot: captureInterruptedTerminalSnapshot(sources, workspaceKey, 9) };
    },
  };
}

test("the runtime's own workspace gets the redacted capture for its exact workspace key", () => {
  const owner = terminalOwner();
  const answer = answerInterruptedTerminalSnapshotRequest(params(own), runtime, owner.snapshot);
  assert.ok("response" in answer);
  const response = orvletInterruptedTerminalSnapshotResponseSchema.parse(answer.response);
  assert.deepEqual(owner.keys, ["remote:ssh:host:/repo"]);
  assert.ok(response.ok && response.snapshot);
  assert.deepEqual(response.snapshot.terminals.map((tab) => tab.terminalId), ["a"]);
  assert.doesNotMatch(response.snapshot.terminals[0]!.outputTail, /ghp_abcdefghij/u);
  assert.equal(response.snapshot.terminals[0]!.outputTail.includes("\u001b"), false, "no escape sequences");
});

test("another workspace, the same path without the identity, or bad params are refused", () => {
  const owner = terminalOwner();
  for (const workspace of [
    { workspacePath: "/repo", workspaceKey: "/repo" },
    { workspacePath: "/other", workspaceIdentity: "remote:ssh:host:/repo", workspaceKey: "remote:ssh:host:/repo" },
  ]) {
    const answer = answerInterruptedTerminalSnapshotRequest(params(workspace), runtime, owner.snapshot);
    assert.ok("error" in answer && /does not match/u.test(answer.error.message));
  }
  assert.ok("error" in answerInterruptedTerminalSnapshotRequest({ requestId: "r" }, runtime, owner.snapshot));
  assert.deepEqual(owner.keys, []);
});

test("a Host without terminals, or a failing owner, answers ok:false", () => {
  const none = answerInterruptedTerminalSnapshotRequest(params(own), runtime, undefined);
  assert.ok("response" in none && !none.response.ok);
  const failing = answerInterruptedTerminalSnapshotRequest(params(own), runtime, () => {
    throw new Error("terminal owner gone");
  });
  assert.ok("response" in failing && !failing.response.ok && /owner gone/u.test(failing.response.errorMessage));
});
