// Settings → Plugins → an installed plugin's page: manifest starter prompts
// (specs/plugin-starter-prompts.md; ledger row 1676).
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pluginStarterPrompts.row1676.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletPluginInfo } from "@orvlet/shared";
import { orvletPluginInfoSchema } from "@orvlet/shared";
import { PluginStarterPromptsSection, visiblePluginStarterPrompts } from "../src/settings/PluginStarterPrompts.js";

function info(extra: Partial<OrvletPluginInfo> = {}): OrvletPluginInfo {
  return {
    id: "notes@local",
    name: "notes",
    enabled: true,
    source: "local",
    marketplace: "local",
    skillRootCount: 0,
    commandRootCount: 0,
    mcpServerNames: [],
    rootPath: "/plugins/notes",
    starterPrompts: ["Summarize today's notes", "Find notes about the launch"],
    ...extra,
  };
}

async function render(element: React.ReactElement) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(element));
  return { container, root };
}

test("an installed, enabled plugin lists its prompts; choosing one asks for a new task with that text", async () => {
  const started: string[] = [];
  const view = await render(<PluginStarterPromptsSection info={info()} onStartPrompt={(prompt) => started.push(prompt)} />);
  try {
    const buttons = [...view.container.querySelectorAll("[data-testid=plugin-starter-prompt]")] as HTMLButtonElement[];
    assert.deepEqual(buttons.map((button) => button.textContent), ["Summarize today's notes", "Find notes about the launch"]);
    assert.match(view.container.textContent ?? "", /nothing is sent/u);
    await act(async () => buttons[1]!.click());
    assert.deepEqual(started, ["Find notes about the launch"]);
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("a disabled, blocked or missing plugin shows no prompts", async () => {
  assert.deepEqual(visiblePluginStarterPrompts(info({ enabled: false })), []);
  assert.deepEqual(visiblePluginStarterPrompts(info({ managedBlockReason: "Blocked by your administrator." })), []);
  assert.deepEqual(visiblePluginStarterPrompts(info({ packageStatus: "missing" })), []);
  assert.deepEqual(visiblePluginStarterPrompts(undefined), []);
  const view = await render(<PluginStarterPromptsSection info={info({ enabled: false })} onStartPrompt={() => undefined} />);
  try {
    assert.equal(view.container.querySelector("[data-testid=plugin-starter-prompts]"), null);
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("the plugin list schema bounds starter prompts", () => {
  assert.equal(orvletPluginInfoSchema.safeParse(info()).success, true);
  assert.equal(orvletPluginInfoSchema.safeParse(info({ starterPrompts: ["x".repeat(301)] })).success, false);
  assert.equal(orvletPluginInfoSchema.safeParse(info({ starterPrompts: Array.from({ length: 7 }, (_, i) => `p${i}`) })).success, false);
});
