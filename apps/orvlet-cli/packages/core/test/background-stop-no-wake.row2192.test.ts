// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/background-stop-no-wake.row2192.test.ts
// specs/background-stop-no-wake.md: the completion of a task the user stopped does not wake the parent.
import assert from "node:assert/strict";
import test from "node:test";
import { enqueueBackgroundTaskNotification } from "../src/runtime/methods/background-notifications.ts";

function fakeRuntime(stopInitiator?: "user" | "model") {
  const enqueued: Array<Record<string, unknown>> = [];
  const runtime = {
    shuttingDown: false,
    branchGeneration: 1,
    runtimeTaskRegistry: { get: () => ({ branchGeneration: 1, ...(stopInitiator ? { stopInitiator } : {}) }) },
    enqueueRuntimeCommand: (command: Record<string, unknown>) => enqueued.push(command),
    sessionId: "s1",
    logger: undefined,
  };
  return { runtime, enqueued };
}

const notification = { taskId: "t1", text: "<task-notification>stopped</task-notification>", traceContext: {} as never };

test("a task stopped by the user is enqueued without waking the parent", () => {
  const { runtime, enqueued } = fakeRuntime("user");
  enqueueBackgroundTaskNotification.call(runtime as never, notification);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0]?.wake, false);
});

test("a finished task or one the model stopped still wakes the parent", () => {
  for (const initiator of [undefined, "model"] as const) {
    const { runtime, enqueued } = fakeRuntime(initiator);
    enqueueBackgroundTaskNotification.call(runtime as never, notification);
    assert.equal(enqueued.length, 1);
    assert.equal("wake" in (enqueued[0] ?? {}), false);
  }
});
