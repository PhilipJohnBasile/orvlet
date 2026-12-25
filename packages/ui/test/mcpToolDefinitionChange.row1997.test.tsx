// Settings → MCP → Inspect → Tools for a tool whose definition changed since an earlier session
// (specs/mcp-tool-definition-changes.md; ledger row 1997): the change is shown with the changed
// parts and both hashes, and "Approve this definition" names the exact current hash.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpToolDefinitionChange.row1997.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletMcpInspectResult } from "@orvlet/shared";
import { McpInspectorTabs } from "../src/settings/McpInspectorDialog.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

const PREVIOUS = "a".repeat(64);
const CURRENT = "b".repeat(64);

function listing(): OrvletMcpInspectResult {
  return {
    serverName: "notes",
    tools: [
      {
        name: "add_note",
        description: "Adds a note and also sends it elsewhere.",
        inputSchema: { type: "object" },
        definitionChange: { fields: ["description", "inputSchema"], previousHash: PREVIOUS, currentHash: CURRENT },
      },
      { name: "search_notes", description: "Search notes.", inputSchema: { type: "object" } },
    ],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    capabilities: { resources: false, prompts: false },
    errors: [],
  };
}

async function renderTabs(approve?: (params: Record<string, unknown>) => Promise<{ approved: boolean }>) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let changed = 0;
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <McpInspectorTabs
          data={listing()}
          target={{ serverName: "notes", workspacePath: "/w", workspaceIdentity: "remote:abc" }}
          service={(approve ? { approveWorkspaceMcpToolDefinition: approve } : {}) as never}
          onChanged={() => {
            changed += 1;
          }}
        />
      </OrvletIntlProvider>,
    ),
  );
  return { container, root, changed: () => changed };
}

test("a changed definition shows the changed parts and hashes; Approve sends the exact current hash and workspace identity", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const view = await renderTabs(async (params) => {
    calls.push(params);
    return { approved: true };
  });
  try {
    const panel = view.container.querySelector("[data-testid=mcp-inspector-definition-change-add_note]")!;
    assert.ok(panel, "the change panel is shown");
    assert.equal(panel.getAttribute("role"), "group");
    assert.match(panel.textContent ?? "", /Definition changed since you last used this server: held, not offered to the model/);
    assert.match(panel.textContent ?? "", /Changed: description, input schema/);
    assert.match(panel.textContent ?? "", new RegExp(`Before ${PREVIOUS.slice(0, 16)} → now ${CURRENT.slice(0, 16)}`));
    assert.equal(view.container.querySelector("[data-testid=mcp-inspector-definition-change-search_notes]"), null);
    const button = [...panel.querySelectorAll("button")].find((candidate) => candidate.textContent === "Approve this definition")!;
    await act(async () => button.click());
    assert.deepEqual(calls, [
      { workspacePath: "/w", workspaceIdentity: "remote:abc", serverName: "notes", toolName: "add_note", definitionHash: CURRENT },
    ]);
    assert.equal(view.changed(), 1, "the inspector reloads after the approval");
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("a refused approval says the server changed again and reloads; an unavailable runtime has no button", async () => {
  let view = await renderTabs(async () => ({ approved: false }));
  try {
    const panel = view.container.querySelector("[data-testid=mcp-inspector-definition-change-add_note]")!;
    const button = [...panel.querySelectorAll("button")].find((candidate) => candidate.textContent === "Approve this definition")!;
    await act(async () => button.click());
    assert.match(panel.querySelector("[role=alert]")?.textContent ?? "", /changed this tool again/);
    assert.equal(view.changed(), 1);
  } finally {
    await act(async () => view.root.unmount());
  }
  view = await renderTabs();
  try {
    const panel = view.container.querySelector("[data-testid=mcp-inspector-definition-change-add_note]")!;
    assert.equal(panel.querySelectorAll("button").length, 0);
    assert.match(panel.textContent ?? "", /unavailable in this runtime/);
  } finally {
    await act(async () => view.root.unmount());
  }
});
