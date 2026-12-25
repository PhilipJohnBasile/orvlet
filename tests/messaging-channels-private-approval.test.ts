// Run with: pnpm exec tsx --test tests/messaging-channels-private-approval.test.ts
// specs/composer-context-references.md, "Sharing": a private `!!command`'s approval gets no reply
// code in a chat, so no chat member can answer it; an ordinary approval still gets one.
import assert from "node:assert/strict";
import test from "node:test";
import type { RemoteTaskDetail } from "../packages/shared/src/remoteControl.ts";
import { advanceReplyTurn, createReplyTurn } from "../packages/desktop/src/main/messagingChannels/channelReplies.ts";

function detail(pending: RemoteTaskDetail["pending"]): RemoteTaskDetail {
  return {
    taskId: "task-1",
    title: "Build",
    status: "approval",
    canStop: true,
    canReply: false,
    items: [],
    olderItemsOmitted: false,
    pending,
  };
}

test("a private command's approval gets no reply code; an ordinary one does", () => {
  const turn = createReplyTurn({ channelId: "c", chatId: "chat", taskId: "task-1", senderId: "s", kind: "start", baseline: 0, startedAt: 0 });
  const privateEffects = advanceReplyTurn(
    turn,
    detail({
      kind: "approval",
      interactionId: "private-approval",
      title: "A private command waits for approval on the Mac",
      canApprove: false,
      needsMac: true,
      canDeny: false,
      private: true,
    }),
    1,
    () => 0,
    new Set(),
  );
  assert.equal(privateEffects.some((effect) => effect.kind === "approval"), false);
  assert.equal(turn.approvals.size, 0);
  const ordinary = advanceReplyTurn(
    turn,
    detail({ kind: "approval", interactionId: "i-2", title: "Run npm test", canApprove: true, needsMac: false, canDeny: true }),
    2,
    () => 0,
    new Set(),
  );
  assert.equal(ordinary.filter((effect) => effect.kind === "approval").length, 1);
});
