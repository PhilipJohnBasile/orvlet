// Stop shows that it was pressed and says when it failed (specs/stop.md, "Feedback").
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/stopFeedback.conversationLoop.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|wav|css)(\?.*)?$/u.test(url)) {
      return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(url)};` };
    }
    return nextLoad(url, context);
  },
});

const { useV4StopRequest } = await import("../src/v4/useV4StopRequest.js");

type HookState = ReturnType<typeof useV4StopRequest>;

type HookProps = { canStop: boolean; foregroundExecutionId?: string; projectedStopping?: boolean };

async function mountHook(initial: HookProps) {
  const failures: Array<string | undefined> = [];
  let latest!: HookState;
  let setProps!: (next: HookProps) => void;
  function Harness() {
    const [props, set] = React.useState(initial);
    setProps = set;
    latest = useV4StopRequest({
      sessionId: "s1",
      canStop: props.canStop,
      foregroundExecutionId: props.foregroundExecutionId,
      projectedStopping: props.projectedStopping,
      onFailure: (message) => failures.push(message),
    });
    return null;
  }
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Harness />));
  return {
    failures,
    get state() {
      return latest;
    },
    update: (next: HookProps) => act(async () => setProps(next)),
    unmount: () => act(async () => root.unmount()),
  };
}

const ack = (status: CommandAck["status"], message?: string) =>
  ({ commandId: "c", status, revisionAtDecision: 1, ...(message ? { message } : {}) }) as CommandAck;

test("a rejecting dispatch shows exactly one warning and leaves the stopping state", async () => {
  const hook = await mountHook({ canStop: true, foregroundExecutionId: "fx1" });
  try {
    await act(async () => hook.state.requestStop(() => Promise.reject(new Error("host gone"))));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.equal(hook.failures.length, 1);
    assert.equal(hook.state.stopRequested, false);
  } finally {
    await hook.unmount();
  }
});

test("a late refusal from a superseded execution leaves the new run alone", async () => {
  const hook = await mountHook({ canStop: true, foregroundExecutionId: "old" });
  const result = Promise.withResolvers<CommandAck>();
  try {
    await act(async () => hook.state.requestStop(() => result.promise));
    await hook.update({ canStop: true, foregroundExecutionId: "new" });
    await act(async () => hook.state.requestStop(async () => ack("accepted")));
    await act(async () => result.resolve(ack("rejected", "Owner changed")));
    assert.deepEqual(hook.failures, []);
    assert.equal(hook.state.stopRequested, true);
  } finally {
    await hook.unmount();
  }
});

test("a refused ack warns once with its message; a noop ack is silent", async () => {
  const hook = await mountHook({ canStop: true, foregroundExecutionId: "fx1" });
  try {
    await act(async () => hook.state.requestStop(async () => ack("rejected", "Owner changed")));
    assert.deepEqual(hook.failures, ["Owner changed"]);
    assert.equal(hook.state.stopRequested, false);
    await act(async () => hook.state.requestStop(async () => ack("noop")));
    assert.equal(hook.failures.length, 1);
    assert.equal(hook.state.stopRequested, false);
  } finally {
    await hook.unmount();
  }
});

test("the stopping state starts on the click and ends when canStop turns false", async () => {
  const hook = await mountHook({ canStop: true, foregroundExecutionId: "fx1" });
  try {
    let resolveAck!: (value: CommandAck) => void;
    await act(async () => hook.state.requestStop(() => new Promise<CommandAck>((resolve) => (resolveAck = resolve))));
    assert.equal(hook.state.stopRequested, true, "stopping right after the click");
    await act(async () => resolveAck(ack("accepted")));
    assert.equal(hook.state.stopRequested, true, "an accepted stop keeps showing until the run ends");
    await hook.update({ canStop: false, foregroundExecutionId: "fx1" });
    assert.equal(hook.state.stopRequested, false);
    // A new run is not shown as stopping.
    await hook.update({ canStop: true, foregroundExecutionId: "fx2" });
    assert.equal(hook.state.stopRequested, false);
    assert.equal(hook.failures.length, 0);
  } finally {
    await hook.unmount();
  }
});

test("a different foreground execution clears a pending stop", async () => {
  const hook = await mountHook({ canStop: true, foregroundExecutionId: "fx1" });
  try {
    await act(async () => hook.state.requestStop(async () => ack("accepted")));
    assert.equal(hook.state.stopRequested, true);
    await hook.update({ canStop: true, foregroundExecutionId: "fx2" });
    assert.equal(hook.state.stopRequested, false);
  } finally {
    await hook.unmount();
  }
});

test("the projection takes over the stopping state from the local flag", async () => {
  // specs/stop.md, "Feedback": the CLI records an accepted Stop as control.stopState "stopping".
  const hook = await mountHook({ canStop: true, foregroundExecutionId: "fx1" });
  try {
    await act(async () => hook.state.requestStop(async () => ack("accepted")));
    assert.equal(hook.state.stopRequested, true, "the local flag covers the gap after the click");
    await hook.update({ canStop: true, foregroundExecutionId: "fx1", projectedStopping: true });
    assert.equal(hook.state.stopRequested, false, "the projected state owns Stopping from now on");
    // If the projection no longer says stopping (for example a reconnect to a run that already ended and
    // a new one started), the old local flag does not come back.
    await hook.update({ canStop: true, foregroundExecutionId: "fx1", projectedStopping: false });
    assert.equal(hook.state.stopRequested, false);
    assert.equal(hook.failures.length, 0);
  } finally {
    await hook.unmount();
  }
});

test("a window that reconnects mid-stop has no local flag and relies on the projection", async () => {
  const hook = await mountHook({ canStop: true, foregroundExecutionId: "fx1", projectedStopping: true });
  try {
    assert.equal(hook.state.stopRequested, false);
    // Pressing Stop again while the projection already says stopping keeps the flag off once more.
    await act(async () => hook.state.requestStop(async () => ack("noop")));
    assert.equal(hook.state.stopRequested, false);
    assert.equal(hook.failures.length, 0, "a noop for an execution that is already stopping is silent");
  } finally {
    await hook.unmount();
  }
});
