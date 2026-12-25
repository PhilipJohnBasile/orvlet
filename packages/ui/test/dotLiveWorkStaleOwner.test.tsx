// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/dotLiveWorkStaleOwner.test.tsx
// specs/dots.md, "Owner fencing of live controls" and "Dead owner".
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { CommandAck, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { agentManagerStopEnvelope } from "../src/agent-manager/agentManagerCommands.js";
import {
  isStaleOwnerAck,
  liveWorkCommand,
  liveWorkControlsAvailable,
} from "../src/settings/dot/dotLiveWorkCommands.js";
import { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";

const snapshot = (canStop: boolean, logEpoch = "epoch-run-1") =>
  ({
    logEpoch,
    control: {
      canStop,
      activeWorks: [{ foregroundExecutionId: "exec-1" }],
    },
  }) as unknown as ConversationSnapshot;

test("live-work controls are available only for a live projection with a snapshot", () => {
  assert.equal(liveWorkControlsAvailable({ status: "live", snapshot: snapshot(true) }), true);
  for (const status of ["connecting", "reconnecting", "error", "idle"]) {
    assert.equal(liveWorkControlsAvailable({ status, snapshot: snapshot(true) }), false, status);
  }
  assert.equal(liveWorkControlsAvailable({ status: "live", snapshot: null }), false);
});

test("every live-work control carries the epoch of the run it was rendered from", () => {
  const stop = agentManagerStopEnvelope("sess_dot", snapshot(true));
  assert.equal(stop?.type, "stop");
  assert.equal(stop?.baseLogEpoch, "epoch-run-1");
  assert.deepEqual(stop?.payload, { expectedForegroundExecutionId: "exec-1" });
  assert.equal(agentManagerStopEnvelope("sess_dot", snapshot(false)), null, "cannot stop");

  const cancel = liveWorkCommand(
    { type: "cancelBackgroundWork", payload: { workId: "work-1" } },
    "sess_dot",
    snapshot(true),
  );
  assert.equal(cancel.baseLogEpoch, "epoch-run-1");
  assert.equal(cancel.sessionId, "sess_dot");
  const redirect = liveWorkCommand(
    { type: "messageSubagent", payload: { childSessionId: "sess_child", message: "Summarize." } },
    "sess_dot",
    snapshot(true),
  );
  assert.equal(redirect.baseLogEpoch, "epoch-run-1");
});

test("a stale-epoch ack is recognised as a dead owner, not as success or another rejection", () => {
  const ack = (status: CommandAck["status"], reasonCode?: string) =>
    ({
      commandId: "c",
      status,
      revisionAtDecision: 1,
      ...(reasonCode ? { reasonCode } : {}),
    }) as CommandAck;
  assert.equal(isStaleOwnerAck(ack("stale", "proto.staleLogEpoch")), true);
  assert.equal(isStaleOwnerAck(ack("stale", "proto.staleRevision")), false);
  assert.equal(isStaleOwnerAck(ack("accepted")), false);
  assert.equal(isStaleOwnerAck(ack("rejected", "proto.staleLogEpoch")), false);
});

test("when the owning agent process ends the projection leaves its run, and rejoins the new one", async () => {
  const lifecycle = new Set<(state: "available" | "unavailable") => void>();
  const subscribed: string[] = [];
  let epoch = "epoch-run-1";
  const transport = {
    async subscribe() {
      subscribed.push(epoch);
      return {
        ack: {
          subscriptionId: `sub-${subscribed.length}`,
          mode: "snapshot" as const,
          logEpoch: epoch,
        },
      };
    },
    activate() {},
    async resync() {
      throw new Error("unexpected resync");
    },
    async unsubscribe() {},
    onFrame: () => () => {},
    onAssemblyFault: () => () => {},
    onRuntimeRestart: () => () => {},
    onRuntimeLifecycle(listener: (state: "available" | "unavailable") => void) {
      lifecycle.add(listener);
      return () => lifecycle.delete(listener);
    },
  };
  const store = new ConversationProjectionStore("conversation/sess_dot", transport as never);
  const flush = async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  };
  try {
    await store.connect();
    await flush();
    assert.equal(store.getState().subscriptionId, "sub-1");

    for (const listener of lifecycle) listener("unavailable");
    await flush();
    assert.equal(store.getState().subscriptionId, null, "the dead owner's subscription is dropped");
    assert.notEqual(store.getState().status, "live", "controls hide while not live");

    epoch = "epoch-run-2";
    for (const listener of lifecycle) listener("available");
    await flush();
    assert.equal(subscribed.at(-1), "epoch-run-2", "rejoins the new owner's run");
  } finally {
    store.close?.();
  }
});
