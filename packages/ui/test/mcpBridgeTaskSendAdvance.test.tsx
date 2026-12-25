import "./domGlobals.js";
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { CommandAck, CommandEnvelope, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { V4ConversationContext, type V4ConversationContextValue } from "../src/v4/V4ConversationContext.js";
import {
  captureSendSnapshotBaseline,
  hasSendReflectedInSnapshot,
  TaskSendWorker,
} from "../src/mcp-bridge/McpBridgeTaskSend.js";

function makeSnapshot(overrides: {
  sessionId?: string;
  phase?: ConversationSnapshot["control"]["phase"];
  totalCount?: number;
  queueCount?: number;
} = {}): ConversationSnapshot {
  const queueCount = overrides.queueCount ?? 0;
  return {
    sessionId: overrides.sessionId ?? "task-1",
    control: { phase: overrides.phase ?? "completedSuccess" },
    rows: { totalCount: overrides.totalCount ?? 4, window: [] },
    queue: {
      items: Array.from({ length: queueCount }, (_, idx) => ({ queueItemId: `q-${idx}` })),
    },
  } as unknown as ConversationSnapshot;
}

function createMockLayer(initial: ConversationSnapshot) {
  let current = initial;
  const listeners = new Set<() => void>();
  const store = {
    getState: () => ({ status: "live" as const, snapshot: current }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  let released = false;
  const layer = {
    acquire: () => ({
      store,
      release: () => {
        released = true;
      },
    }),
  };
  const emit = (next: ConversationSnapshot) => {
    current = next;
    for (const listener of [...listeners]) listener();
  };
  return { layer, emit, isReleased: () => released };
}

async function mountWorker(options: {
  initial: ConversationSnapshot;
  ackStatus?: CommandAck["status"];
  advanceTimeoutMs?: number;
}) {
  const mockLayer = createMockLayer(options.initial);
  const commands: CommandEnvelope[] = [];
  const responses: unknown[] = [];
  const sendCommand = async (command: CommandEnvelope) => {
    commands.push(command);
    return { commandId: command.commandId, status: options.ackStatus ?? "accepted" } as CommandAck;
  };
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  let unmounted = false;
  await act(async () => {
    root.render(
      <V4ConversationContext.Provider
        value={{ layer: mockLayer.layer, sendCommand } as unknown as V4ConversationContextValue}
      >
        <TaskSendWorker
          taskId="task-1"
          text="Run follow-up"
          outputSchema={{ type: "object" }}
          advanceTimeoutMs={options.advanceTimeoutMs ?? 5_000}
          respond={(outcome) => {
            responses.push(outcome);
          }}
        />
      </V4ConversationContext.Provider>,
    );
  });
  const unmount = async () => {
    if (!unmounted) {
      unmounted = true;
      await act(async () => root.unmount());
      container.remove();
    }
  };
  return { ...mockLayer, commands, responses, unmount };
}

test("hasSendReflectedInSnapshot distinguishes stale completed state from new turn or queue advance", () => {
  const idleBefore = captureSendSnapshotBaseline(makeSnapshot({ phase: "completedSuccess", totalCount: 4, queueCount: 0 }));
  assert.equal(hasSendReflectedInSnapshot(makeSnapshot({ phase: "completedSuccess", totalCount: 4, queueCount: 0 }), idleBefore), false);
  assert.equal(hasSendReflectedInSnapshot(makeSnapshot({ phase: "running", totalCount: 4, queueCount: 0 }), idleBefore), true);
  assert.equal(hasSendReflectedInSnapshot(makeSnapshot({ phase: "completedSuccess", totalCount: 5, queueCount: 0 }), idleBefore), true);

  const runningBefore = captureSendSnapshotBaseline(makeSnapshot({ phase: "running", totalCount: 4, queueCount: 0 }));
  assert.equal(hasSendReflectedInSnapshot(makeSnapshot({ phase: "running", totalCount: 4, queueCount: 0 }), runningBefore), false);
  assert.equal(hasSendReflectedInSnapshot(makeSnapshot({ phase: "running", totalCount: 4, queueCount: 1 }), runningBefore), true);
});

test("TaskSendWorker waits after accepted sendText until live snapshot reflects the new turn", async () => {
  const h = await mountWorker({
    initial: makeSnapshot({ phase: "completedSuccess", totalCount: 4, queueCount: 0 }),
  });
  try {
    assert.equal(h.commands.length, 1);
    assert.equal(h.responses.length, 0, "must not resolve while snapshot still shows stale done state");

    // Unrelated stale snapshot tick does not prematurely resolve
    await act(async () => {
      h.emit(makeSnapshot({ phase: "completedSuccess", totalCount: 4, queueCount: 0 }));
    });
    assert.equal(h.responses.length, 0);

    // Transition to running reflects the accepted send immediately
    await act(async () => {
      h.emit(makeSnapshot({ phase: "running", totalCount: 5, queueCount: 0 }));
    });
    assert.deepEqual(h.responses, [{ ok: true, result: { taskId: "task-1" } }]);
  } finally {
    await h.unmount();
  }
});

test("TaskSendWorker resolves duplicate acks immediately and falls back cleanly on advance timeout", async () => {
  const dup = await mountWorker({
    initial: makeSnapshot({ phase: "completedSuccess", totalCount: 4, queueCount: 0 }),
    ackStatus: "duplicate",
  });
  try {
    assert.deepEqual(dup.responses, [{ ok: true, result: { taskId: "task-1" } }]);
  } finally {
    await dup.unmount();
  }

  const timedOut = await mountWorker({
    initial: makeSnapshot({ phase: "completedSuccess", totalCount: 4, queueCount: 0 }),
    advanceTimeoutMs: 40,
  });
  try {
    assert.equal(timedOut.responses.length, 0);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(timedOut.responses, [{ ok: true, result: { taskId: "task-1" } }]);
  } finally {
    await timedOut.unmount();
  }
});
