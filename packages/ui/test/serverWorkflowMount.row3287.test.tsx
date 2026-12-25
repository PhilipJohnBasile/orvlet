// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ServerWorkflowWorkbenchProps } from "../src/workflows/index.js";

mock.module(new URL("../src/i18n/IntlProvider.tsx", import.meta.url), {
  namedExports: { useOrvletIntl: () => ({ locale: "en", intl: { formatMessage: ({ id }: { id: string }) => id } }) },
});
mock.module(new URL("../src/settings/AutomationDesignPrimitives.tsx", import.meta.url), {
  namedExports: { AutomationRefreshIcon: () => null },
});
const tabs: never[] = [];
mock.module(new URL("../src/store/TabStoreProvider.tsx", import.meta.url), {
  namedExports: { useTabStore: (select: (state: { tabs: never[] }) => unknown) => select({ tabs }) },
});
for (const [path, name] of [
  ["../src/settings/saved-workflows/SavedWorkflowGlobalGroup.tsx", "SavedWorkflowGlobalGroup"],
  ["../src/settings/saved-workflows/SavedWorkflowProjectGroup.tsx", "SavedWorkflowProjectGroup"],
  ["../src/settings/saved-workflows/visual-editor/NewVisualWorkflowView.tsx", "NewVisualWorkflowView"],
] as const) mock.module(new URL(path, import.meta.url), { namedExports: { [name]: () => null } });
mock.module(new URL("../src/ControlHintTooltip.tsx", import.meta.url), {
  namedExports: { ControlHintTooltip: ({ children }: { children: React.ReactNode }) => children },
});
const { SavedWorkflowsSection } = await import("../src/settings/saved-workflows/SavedWorkflowsSection.js");

test("Saved Workflows mounts owner-bound live runs and passes exact command callbacks", async (t) => {
  const originalFormData = globalThis.FormData;
  globalThis.FormData = testDom.window.FormData;
  t.after(() => { globalThis.FormData = originalFormData; });
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  t.after(() => act(() => root.unmount()));
  const send = t.mock.fn<ServerWorkflowWorkbenchProps["onSignal"]>(async () => {});
  const serverWorkflow = {
    snapshot: { workspaceKey: "remote:A", definitions: [], runs: [], hooks: [], signals: [],
      kv: [{ workspaceKey: "remote:A", namespace: "state", name: "visible", value: "Owner value" }] },
    onSignal: send,
    onAnswerQuestion: async () => {},
  } satisfies Omit<ServerWorkflowWorkbenchProps, "workspacePath" | "workspaceIdentity">;
  const render = async (identity: string, binding = true) => act(async () => {
    root.render(<SavedWorkflowsSection header={<h1>Saved workflows</h1>} workspacePath="/same"
      workspaceIdentity={identity} serverWorkflow={binding ? serverWorkflow : undefined} />);
  });
  await render(" remote:A ");
  const panel = container.querySelector("details")!;
  assert.equal(panel.querySelector("summary")?.textContent, "Live runs");
  assert.equal(panel.open, false);
  await act(async () => panel.querySelector("summary")!.click());
  assert.equal(panel.open, true);
  assert.ok(panel.querySelector('section[aria-label="Workflow workbench"]'));
  assert.match(container.textContent!, /Saved workflows/);
  assert.match(panel.textContent!, /Owner value/);
  const form = panel.querySelector<HTMLFormElement>('form[aria-label="Send signal"]')!;
  for (const [name, value] of [["channel", "ready"], ["signalKey", "once"], ["payload", "true"]]) {
    (form.elements.namedItem(name!) as HTMLInputElement).value = value!;
  }
  await act(async () => form.requestSubmit());
  assert.deepEqual(send.mock.calls[0]?.arguments, [{ workspaceKey: "remote:A", channel: "ready", signalKey: "once", payload: true }]);
  await render("remote:B");
  assert.equal(container.querySelector("details")!.open, false);
  assert.match(container.textContent!, /Workflow data unavailable/);
  assert.doesNotMatch(container.textContent!, /Owner value/);
  await render("remote:A", false);
  assert.equal(container.querySelector("details"), null);
});
