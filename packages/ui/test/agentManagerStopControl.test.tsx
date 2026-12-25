import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { CommandAck, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { AgentManagerStopControl } from "../src/agent-manager/AgentManagerStopControl.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

test("the Agents control keeps its spinner after ack until the leased state arrives", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const stopRef = { current: null as (() => void) | null };
  let requests = 0;
  let response: CommandAck["status"] = "accepted";
  function render(runId: string, state: "stoppable" | "stopping") {
    const snapshot = {
      sessionId: "session",
      logEpoch: "agent-1",
      control: { canStop: true, stopState: state, activeWorks: [{ foregroundExecutionId: runId }] },
    } as unknown as ConversationSnapshot;
    return act(async () => root.render(
      <OrvletIntlProvider>
        <AgentManagerStopControl
          key={runId}
          snapshot={snapshot}
          shortcut="Command+."
          stopRef={stopRef}
          sendCommand={async (command) => {
            requests++;
            assert.deepEqual(command.payload, { expectedForegroundExecutionId: runId });
            assert.equal(command.baseLogEpoch, snapshot.logEpoch);
            return { commandId: command.commandId, status: response, revisionAtDecision: 1 } as CommandAck;
          }}
        />
      </OrvletIntlProvider>,
    ));
  }
  const button = () => container.querySelector("button")!;
  const checkStopping = () => {
    assert.equal(button().disabled, true);
    assert.match(button().textContent, /Stopping…/);
    assert.ok(button().querySelector("svg.animate-spin"));
    assert.equal(stopRef.current, null);
  };
  try {
    await render("one", "stoppable");
    await act(async () => button().click());
    checkStopping();
    await render("one", "stoppable");
    checkStopping();
    await render("one", "stopping");
    checkStopping();
    assert.equal(requests, 1);
    await render("two", "stoppable");
    assert.equal(button().disabled, false);
    response = "noop";
    await act(async () => stopRef.current?.());
    assert.equal(button().disabled, false);
    assert.equal(container.querySelector('[role="alert"]'), null);
    response = "rejected";
    await act(async () => button().click());
    assert.ok(container.querySelector('[role="alert"]'));
    assert.equal(button().disabled, false);
    assert.equal(requests, 3);
    await render("three", "stopping");
    checkStopping();
    assert.equal(container.querySelector('[role="alert"]'), null);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
