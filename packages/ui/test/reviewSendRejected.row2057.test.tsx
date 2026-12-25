// Row 2057 (specs/review-feedback.md, "Rejected sends"): through the real review-comments hook and the
// real conversation transport over a fake agent service, a send the task rejects before the turn starts
// marks nothing as sent, shows why, and leaves the comments as drafts; once the task accepts, they are marked sent.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, ReviewComment } from "@orvlet/services";
import { V4_WIRE_PROTOCOL_VERSION } from "@orvlet/shared/orvlet-protocol-v4";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useReviewComments, type ReviewCommentsState } from "../src/hooks/useReviewComments.js";

async function settle(predicate: () => boolean, label: string) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  assert.fail(label);
}

test("a rejected send keeps the comments as drafts and says why; an accepted one marks them sent", async () => {
  const stored: ReviewComment[] = [
    { id: "c1", anchor: { kind: "code", path: "src/a.ts", startLine: 1, endLine: 1, code: "x" }, body: "Check", status: "open", createdAt: 1, updatedAt: 1 },
  ];
  const marked: string[][] = [];
  const delivery: Array<string | undefined> = [];
  const reviewCommentService = {
    list: async () => stored.map((comment) => ({ ...comment })),
    markSent: async ({ ids, deliveredTo }: { ids: string[]; deliveredTo?: string }) => {
      marked.push(ids);
      delivery.push(deliveredTo);
      for (const comment of stored) if (ids.includes(comment.id)) Object.assign(comment, { sentAt: 5, ...(deliveredTo ? { deliveredTo } : {}) });
    },
  };
  let accept = false;
  const agent = {
    async helloConversationV4() {
      return { kind: "hello", protocolVersion: V4_WIRE_PROTOCOL_VERSION, connectionId: "t", clientMode: "desktop-continuous", deliveryProfile: "continuous", serverTime: Date.now(), capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" }, auth: {} };
    },
    async initializeConversationV4() {},
    async subscribeConversationV4() {
      return { ack: { subscriptionId: "conversation-1", mode: "snapshot", logEpoch: "epoch" } };
    },
    async unsubscribeConversationV4() {},
    async sendConversationCommandV4({ envelope }: { envelope: { commandId: string } }) {
      return accept
        ? { commandId: envelope.commandId, status: "accepted", revisionAtDecision: 1, result: { type: "createSession", sessionId: "chat-1" } }
        : { commandId: envelope.commandId, status: "rejected", reasonCode: "guard.noModel", message: "No model is selected for this task.", revisionAtDecision: 1 };
    },
    onDynamicConversationFrame: () => () => ({ dispose() {} }),
    onDynamicSessionsIndexFrame: () => () => ({ dispose() {} }),
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
  };
  let latest: ReviewCommentsState | null = null;
  function Harness() {
    latest = useReviewComments({ taskId: "task-1", workspacePath: "/w" });
    return null;
  }
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () =>
    root.render(
      <ServiceProvider services={{ reviewCommentService, orvletAgentService: agent } as unknown as IServiceAccessor}>
        <TabStoreProvider>
          <Harness />
        </TabStoreProvider>
      </ServiceProvider>,
    ),
  );
  await settle(() => latest?.comments.length === 1, "the comments load");
  let count = -1;
  await act(async () => {
    count = await latest!.send("unsent");
  });
  assert.equal(count, 0, "nothing was sent");
  assert.deepEqual(marked, [], "nothing was marked sent");
  assert.equal(latest!.comments[0]!.sentAt, undefined, "the comment is still a draft");
  assert.equal(latest!.error, "No model is selected for this task. The comments stay unsent.");
  accept = true;
  await act(async () => {
    count = await latest!.send("unsent");
  });
  assert.equal(count, 1);
  assert.deepEqual(marked, [["c1"]]);
  assert.deepEqual(delivery, ["chat-1"], "the comment was delivered to the new review chat");
  await settle(() => latest?.comments[0]?.sentAt === 5, "the comment is marked sent");
  await act(async () => root.unmount());
});
