// Run with (from packages/ui): node --import tsx --experimental-test-module-mocks --test test/remoteStartDispatchFlag.row1936.test.tsx
// Row 1936: a task a paired phone starts is created with startedFromDispatch, so the agent expires its
// Computer Use app approvals after 30 minutes. Only the conversation transport is a fake.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { testDom } from "./domGlobals.js";

const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
mock.module(new URL("../src/v4/V4ConversationContext.tsx", import.meta.url), {
  namedExports: {
    useV4Conversation: () => ({
      sendCommand: async (envelope: { type: string; payload: Record<string, unknown>; commandId: string }) => {
        sent.push({ type: envelope.type, payload: envelope.payload });
        return { status: "accepted", result: { type: "createSession", sessionId: "task-1" }, commandId: envelope.commandId };
      },
    }),
    V4PaneConversationProvider: ({ children }: { children: React.ReactNode }) => children,
  },
});
const { RemoteStarts } = await import("../src/remote-control/RemoteStartWorkers.js");

test("a start from a paired device sends createSession with startedFromDispatch and Ask before changes", async () => {
  sent.length = 0;
  const done: unknown[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <RemoteStarts
          starts={[{ startId: "s-1", workspace: "/Users/me/app", remote: false, prompt: "Fix the build", device: { id: "d-1", name: "iPhone" } }]}
          allowed={[{ workspace: "/Users/me/app", remote: false }]}
          projects={[{ workspacePath: "/Users/me/app", label: "app", isNoProject: false }]}
          models={[]}
          onStartDone={(_start, result) => done.push(result)}
        />,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.type, "createSession");
    assert.equal(sent[0]!.payload.startedFromDispatch, true);
    assert.equal((sent[0]!.payload.firstInput as { mode: string }).mode, "build");
    assert.equal((sent[0]!.payload.firstInput as { text: string }).text, "Fix the build");
    assert.deepEqual(done, [{ outcome: "done", taskId: "task-1", commandId: (done[0] as { commandId: string }).commandId }]);
  } finally {
    await act(async () => root.unmount());
  }
});
