import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IHerdPaneService, OrvletPaneView } from "@orvlet/services";
import { useOrvletPanes } from "../src/herd/useOrvletPanes.js";
(globalThis as unknown as { React: typeof React }).React = React;

const pane = (title: string): OrvletPaneView => ({
  terminalId: "id",
  workspaceKey: "/path",
  cwd: "/path",
  title,
  agent: "Codex",
  status: "working",
});
const flush = async (action: () => void) => {
  await act(async () => {
    action();
    await Promise.resolve();
  });
};

test("a newer event must supersede the pending watch snapshot", async () => {
  let resolve!: (value: OrvletPaneView[]) => void;
  let event!: (value: OrvletPaneView[]) => void;
  const service = {
    onDidChangeOrvletPanes: (listener: typeof event) => {
      event = listener;
      return { dispose() {} };
    },
    watchOrvletPanes: () =>
      new Promise<OrvletPaneView[]>((done) => {
        resolve = done;
      }),
    unwatchOrvletPanes: async () => {},
  } as IHerdPaneService;
  const container = document.createElement("div");
  const root = createRoot(container);
  function View() {
    return (
      <div>
        {useOrvletPanes(service)
          .map((p) => p.title)
          .join(",")}
      </div>
    );
  }
  try {
    await flush(() => root.render(<View />));
    await flush(() => event([pane("New")]));
    await flush(() => resolve([pane("Old")]));
    assert.equal(container.textContent, "New");
  } finally {
    await flush(() => root.unmount());
  }
});

test("removing the endpoint must immediately remove its pane view", async () => {
  const service = {
    onDidChangeOrvletPanes: () => ({ dispose() {} }),
    watchOrvletPanes: async () => [pane("Previous")],
    unwatchOrvletPanes: async () => {},
  } as unknown as IHerdPaneService;
  const container = document.createElement("div");
  const root = createRoot(container);
  function View({ source }: { source: IHerdPaneService | null }) {
    return (
      <div>
        {useOrvletPanes(source)
          .map((p) => p.title)
          .join(",")}
      </div>
    );
  }
  try {
    await flush(() => root.render(<View source={service} />));
    assert.equal(container.textContent, "Previous");
    await flush(() => root.render(<View source={null} />));
    assert.equal(container.textContent, "");
  } finally {
    await flush(() => root.unmount());
  }
});
