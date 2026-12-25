// Settings → MCP → Inspect → Tools: the per-tool "Always load" switch and the budget summary
// (specs/mcp-always-loaded-tools.md; ledger row 1678).
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAlwaysLoad.row1678.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletMcpInspectResult } from "@orvlet/shared";
import { McpInspectorTabs } from "../src/settings/McpInspectorDialog.js";
import { withAlwaysLoadTool } from "../src/settings/mcpSettingsShared.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

function listing(tools: Array<{ name: string; active: boolean; serverFlag?: boolean; schemaTokens: number }>): OrvletMcpInspectResult {
  return {
    serverName: "notes",
    tools: tools.map((tool) => ({
      name: tool.name,
      description: `${tool.name} tool.`,
      inputSchema: { type: "object" },
      alwaysLoad: { active: tool.active, serverFlag: tool.serverFlag ?? false, schemaTokens: tool.schemaTokens },
    })),
    resources: [],
    resourceTemplates: [],
    prompts: [],
    capabilities: { resources: false, prompts: false },
    errors: [],
  };
}

async function renderTabs(data: OrvletMcpInspectResult, onSetToolAlwaysLoad?: (toolName: string, alwaysLoad: boolean) => Promise<void>) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let changed = 0;
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <McpInspectorTabs
          data={data}
          target={{ serverName: "notes", workspacePath: "/w" }}
          service={{} as never}
          {...(onSetToolAlwaysLoad ? { onSetToolAlwaysLoad } : {})}
          onChanged={() => {
            changed += 1;
          }}
        />
      </OrvletIntlProvider>,
    ),
  );
  return { container, root, changed: () => changed };
}

test("the switch stores the choice and reloads; the server's flag is explained", async () => {
  const calls: Array<[string, boolean]> = [];
  const view = await renderTabs(
    listing([
      { name: "search", active: false, schemaTokens: 120 },
      { name: "lookup", active: true, serverFlag: true, schemaTokens: 90 },
    ]),
    async (name, value) => {
      calls.push([name, value]);
    },
  );
  try {
    const search = view.container.querySelector("[data-testid=mcp-always-load-switch-search]") as HTMLButtonElement;
    assert.ok(search, "each tool has the switch");
    assert.equal(search.getAttribute("aria-checked"), "false");
    assert.match(view.container.querySelector("[data-testid=mcp-always-load-search]")!.textContent ?? "", /about 120 tokens/);
    await act(async () => search.click());
    assert.deepEqual(calls, [["search", true]]);
    assert.equal(view.changed(), 1);
    assert.match(view.container.querySelector("[data-testid=mcp-always-load-lookup]")!.textContent ?? "", /server asks to load this tool from the start/);
    const summary = view.container.querySelector("[data-testid=mcp-always-load-summary]")!;
    assert.equal(summary.getAttribute("role"), "status");
    assert.match(summary.textContent ?? "", /about 90 of 8,000 schema/);
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("over the budget the summary warns; without a handler the switch is read-only", async () => {
  const view = await renderTabs(
    listing([
      { name: "a", active: true, schemaTokens: 5_000 },
      { name: "b", active: true, schemaTokens: 4_000 },
      { name: "c", active: false, serverFlag: true, schemaTokens: 10 },
    ]),
  );
  try {
    const summary = view.container.querySelector("[data-testid=mcp-always-load-summary]")!;
    assert.equal(summary.getAttribute("role"), "alert");
    assert.match(summary.textContent ?? "", /Only the first tools within the budget are loaded; the others stay deferred\./);
    assert.equal((view.container.querySelector("[data-testid=mcp-always-load-switch-a]") as HTMLButtonElement).disabled, true);
    assert.match(view.container.querySelector("[data-testid=mcp-always-load-c]")!.textContent ?? "", /you turned it off/);
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("withAlwaysLoadTool records true or false and removes the choice for null", () => {
  const base = { type: "stdio", command: "x" } as never;
  const on = withAlwaysLoadTool(base, "search", true);
  assert.deepEqual((on as { alwaysLoadTools?: unknown }).alwaysLoadTools, { search: true });
  const off = withAlwaysLoadTool(on, "lookup", false);
  assert.deepEqual((off as { alwaysLoadTools?: unknown }).alwaysLoadTools, { search: true, lookup: false });
  const cleared = withAlwaysLoadTool(withAlwaysLoadTool(off, "search", null), "lookup", null);
  assert.equal("alwaysLoadTools" in cleared, false);
});
