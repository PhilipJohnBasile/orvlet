import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AgentRow } from "../src/settings/CodingAgentRow.js";

void testDom;

test("a command change, lost availability or a different account needs a new confirmation", async (t) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  t.after(() => { act(() => root.unmount()); host.remove(); });
  const sent: string[] = [];
  const first = "env CODEX_HOME=/one codex logout";
  const second = "env CODEX_HOME=/two codex logout";
  const render = (signOutCommand: string, id = "desk", installed = true) => {
    const agent = {
      id, title: "Desk", installed, signOutCommand, source: "custom" as const,
      integration: "codex", installHint: "Install", env: [],
    };
    act(() => root.render(<OrvletIntlProvider>
      <AgentRow agent={agent} busy={false} onSignOut={async (command) => { sent.push(command); }} />
    </OrvletIntlProvider>));
  };
  const button = (action: string) => host.querySelector<HTMLButtonElement>(`[data-testid^="settings-coding-agent-signout-${action}-"]`);
  const open = async () => {
    assert.equal(button("confirm"), null);
    await act(async () => button("open")!.click());
    assert.ok(button("confirm"));
  };
  render(first);
  await open();
  assert.ok(host.textContent?.includes(first));
  render(second);
  await open();
  render(second, "other");
  await open();
  render(second, "other", false);
  assert.equal(button("open"), null);
  assert.equal(button("confirm"), null);
  render(second, "other");
  await open();
  assert.deepEqual(sent, []);
  await act(async () => button("confirm")!.click());
  assert.deepEqual(sent, [second]);
});
