// Row 3100: the per-agent MCP tools card is off by default, offers the read-only set, and can turn
// the bridge off again. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/codingAgentMcp.row3100.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AgentRow } from "../src/settings/CodingAgentRow.js";

void testDom;

const AGENT: ExternalAgentListItem = {
  id: "fake",
  title: "Fake Agent",
  source: "custom",
  installed: false,
  installHint: "Install it.",
  env: [],
} as never;

function render(tools: readonly string[], onMcpTools: (next: readonly string[]) => Promise<void>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <OrvletIntlProvider>
        <AgentRow agent={AGENT} busy={false} mcpTools={tools} onMcpTools={onMcpTools} />
      </OrvletIntlProvider>,
    ),
  );
  return {
    text: () => host.textContent ?? "",
    input: (tool: string) => host.querySelector(`[data-testid="settings-coding-agent-mcp-fake-${tool}"]`) as HTMLInputElement,
    button: (label: string) => [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === label) as HTMLButtonElement | undefined,
    unmount: () => act(() => root.unmount()),
  };
}

test("the card is off by default and offers the read-only set", async () => {
  const calls: Array<readonly string[]> = [];
  const r = render([], async (next) => {
    calls.push(next);
  });
  assert.match(r.text(), /Orvlet MCP tools: Off/u);
  await act(async () => r.button("Use read-only tools")!.click());
  assert.ok(calls[0]?.includes("list_workspaces"));
  assert.ok(calls[0]?.includes("get_task"));
  assert.ok(!calls[0]?.includes("start_task"));
  assert.equal(r.button("Turn off")?.disabled, true);
  r.unmount();
});

test("checking one tool sends the list with it; unchecking sends the list without it", async () => {
  const checked: Array<readonly string[]> = [];
  const withOne = render([], async (next) => {
    checked.push(next);
  });
  await act(async () => withOne.input("get_task").click());
  assert.deepEqual(checked, [["get_task"]]);
  withOne.unmount();

  const unchecked: Array<readonly string[]> = [];
  const withTwo = render(["list_workspaces", "get_task"], async (next) => {
    unchecked.push(next);
  });
  assert.match(withTwo.text(), /2 selected/u);
  await act(async () => withTwo.input("list_workspaces").click());
  assert.deepEqual(unchecked, [["get_task"]]);
  withTwo.unmount();
});

test("turning the last tool off is available", async () => {
  const calls: Array<readonly string[]> = [];
  const r = render(["get_task"], async (next) => {
    calls.push(next);
  });
  assert.equal(r.button("Turn off")?.disabled, false);
  await act(async () => r.button("Turn off")!.click());
  assert.deepEqual(calls, [[]]);
  r.unmount();
});
