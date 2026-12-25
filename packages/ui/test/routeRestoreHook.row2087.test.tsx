import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { resolveWorkspaceKey } from "@orvlet/shared";
import { useOrvletSessionStore } from "../src/store/orvletSessionStore.js";
import { useRouteRestore } from "../src/v4/useRouteRestore.js";
const document = testDom.window.document;

function fakeAgent() {
  const listeners = new Set<(event: { state: string; workspaceKey: string }) => void>();
  return {
    service: { onAgentRuntimeLifecycle: (listener: never) => { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; } } as never,
    fire: (event: { state: string; workspaceKey: string }) => listeners.forEach((listener) => listener(event)),
    count: () => listeners.size,
  };
}
function Probe(props: { error: string; retry: () => void; agent: ReturnType<typeof fakeAgent> }) {
  useRouteRestore({ errored: true, error: props.error, sessionId: "t1", workspacePath: "/w", retry: props.retry, agentService: props.agent.service });
  return null;
}
async function mount(error: string) {
  const root = createRoot(document.getElementById("root")!);
  const agent = fakeAgent();
  let retries = 0;
  await act(async () => root.render(<Probe error={error} retry={() => { retries += 1; }} agent={agent} />));
  return { root, agent, retries: () => retries };
}

test("a timeout keeps the link and retries once per Host reconnect for this workspace only", async () => {
  const { root, agent, retries } = await mount("timeout while reading the task");
  try {
    const key = resolveWorkspaceKey({ workspacePath: "/w" });
    agent.fire({ state: "unavailable", workspaceKey: key });
    agent.fire({ state: "available", workspaceKey: "/other" });
    assert.equal(retries(), 0, "no retry for another workspace or while unavailable");
    agent.fire({ state: "available", workspaceKey: key });
    assert.equal(retries(), 1);
    agent.fire({ state: "available", workspaceKey: key });
    assert.equal(retries(), 2, "one retry per reconnect, no timer");
  } finally {
    await act(async () => root.unmount());
  }
});
test("the Host's own not-found answer falls back to the workspace and listens for nothing", async () => {
  useOrvletSessionStore.getState().setActiveTaskId("/w", "t1");
  const { root, agent } = await mount("sessionNotFound");
  try {
    assert.equal(agent.count(), 0);
    assert.equal(useOrvletSessionStore.getState().getWorkspaceState("/w").activeTaskId, null);
  } finally {
    await act(async () => root.unmount());
  }
});
