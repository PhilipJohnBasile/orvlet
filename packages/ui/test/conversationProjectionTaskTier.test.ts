// specs/session-fast-mode.md: resumed task-tier changes are applied only from the current conversation subscription.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  ConversationSnapshot,
  ConversationTopicFrame,
} from "@orvlet/shared/orvlet-protocol-v4";
import { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";

function makeSnapshot(
  selection: "flex" | "default" | "priority",
  seq: number,
): ConversationSnapshot {
  return {
    protocolVersion: 1,
    sessionId: "session-tier-resume",
    logEpoch: "epoch-tier-resume",
    seq,
    revision: seq,
    config: {
      provider: "openai",
      model: "gpt-test",
      thought: "",
      thoughtLevels: [],
      followupMode: "queue",
      mode: "build",
      serviceTierSelection: selection,
      fastMode: selection === "priority",
    },
    rows: { window: [], firstRowId: null, totalCount: 0 },
    queue: { items: [] },
    backgroundWorks: [],
    pendingCommands: [],
    pendingInteractions: [],
    control: {} as ConversationSnapshot["control"],
    availability: {} as ConversationSnapshot["availability"],
    inputRouting: {} as ConversationSnapshot["inputRouting"],
    usage: {} as ConversationSnapshot["usage"],
    goal: null,
    plan: null,
    modelTransition: null,
  } as ConversationSnapshot;
}

function frame(
  subscriptionId: string,
  fromSeq: number,
  selection: "default" | "priority",
): ConversationTopicFrame {
  return {
    topic: "conversation/session-tier-resume",
    subscriptionId,
    fromSeq,
    toSeq: fromSeq + 1,
    sentAt: "2026-10-01T12:00:00.000Z",
    payload: {
      kind: "deltas",
      deltas: [
        {
          op: "state.updated",
          patch: {
            config: makeSnapshot(selection, fromSeq + 1).config,
            revision: fromSeq + 1,
          },
        },
      ],
    },
  };
}

function createTransport() {
  const subscribeParams: Array<{ topic: string; base?: { logEpoch: string; seq: number } }> = [];
  const transport = {
    async subscribe(params: { topic: string; base?: { logEpoch: string; seq: number } }) {
      subscribeParams.push(params);
      const index = subscribeParams.length;
      return {
        ack: {
          subscriptionId: `tier-sub-${index}`,
          mode: index === 1 ? ("snapshot" as const) : ("resume" as const),
          logEpoch: "epoch-tier-resume",
        },
      };
    },
    activate() {},
    async resync() {
      throw new Error("unexpected resync");
    },
    async unsubscribe() {},
    onFrame() {
      return () => {};
    },
    onAssemblyFault() {
      return () => {};
    },
    onRuntimeRestart() {
      return () => {};
    },
  };
  return { transport, subscribeParams };
}

test("resumed tier updates replace the task config and ignore frames from the prior subscription", async () => {
  const topic = "conversation/session-tier-resume";
  const { transport, subscribeParams } = createTransport();
  const store = new ConversationProjectionStore(topic, transport as never);

  try {
    await store.connect();
    store.handleFrame(
      {
        topic,
        subscriptionId: "tier-sub-1",
        fromSeq: 0,
        toSeq: 17,
        sentAt: "2026-10-01T11:59:00.000Z",
        payload: { kind: "snapshot", snapshot: makeSnapshot("flex", 17) },
      },
      { deliveryKind: "initial" },
    );

    await store.connect();
    assert.deepEqual(subscribeParams[1], {
      topic,
      base: { logEpoch: "epoch-tier-resume", seq: 17 },
    });

    store.handleFrame(frame("tier-sub-2", 17, "default"), { deliveryKind: "initial" });
    assert.equal(store.getState().snapshot?.seq, 18);
    assert.equal(store.getState().snapshot?.config.serviceTierSelection, "default");
    assert.equal(store.getState().snapshot?.config.fastMode, false);

    store.handleFrame(frame("tier-sub-1", 18, "priority"), { deliveryKind: "online" });
    assert.equal(
      store.getState().snapshot?.seq,
      18,
      "the old subscription cannot change the resumed task",
    );
    assert.equal(store.getState().snapshot?.config.serviceTierSelection, "default");

    store.handleFrame(frame("tier-sub-2", 18, "priority"), { deliveryKind: "online" });
    assert.equal(store.getState().snapshot?.seq, 19);
    assert.equal(store.getState().snapshot?.config.serviceTierSelection, "priority");
    assert.equal(store.getState().snapshot?.config.fastMode, true);
  } finally {
    await store.close();
  }
});
