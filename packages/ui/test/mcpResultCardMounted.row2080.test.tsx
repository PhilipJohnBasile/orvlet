// The real MCP tool call block (specs/mcp-result-card.md, row 2080) mounted in jsdom: server and tool,
// the argument list, ordered text, the collapsed structured tree and the sign-in button of a failure.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpResultCardMounted.row2080.test.tsx
import { testDom } from "./domGlobals.js";
import { registerHooks } from "node:module";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import assert from "node:assert/strict";
import test from "node:test";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { ArtifactOpenerProvider } from "../src/artifacts/ArtifactOpenerContext.js";
import { McpToolCallBlock } from "../src/ToolCallBlocks/renderers/mcp.js";
import type { ToolCallBlockRenderContext } from "../src/ToolCallBlocks/shared.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { consumeInitialSettingsSection } from "../src/lib/settingsNavigation.js";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });

async function mountCard(toolCall: Record<string, unknown>) {
  const root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ServiceProvider services={{} as IServiceAccessor}>
          <TabStoreProvider>
            <ArtifactOpenerProvider available taskId="task-1" workspacePath="/project" onOpen={() => undefined}>
              <McpToolCallBlock
                {...({
                  workspacePath: "/project",
                  toolCallNode: {
                    toolCall: {
                      raw: { display: { kind: "mcp_tool", serverName: "notes-server", toolName: "search_notes" } },
                      toolId: "call-1",
                      toolName: "mcp__notes-server__search_notes",
                      title: "search_notes",
                      status: "completed",
                      ...toolCall,
                    },
                  },
                  isRunning: false,
                  statusLabel: "Completed",
                  canToggle: true,
                  forceOpen: true,
                  childToolList: null,
                } as unknown as ToolCallBlockRenderContext)}
              />
            </ArtifactOpenerProvider>
          </TabStoreProvider>
        </ServiceProvider>
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  return { unmount: () => act(async () => root.unmount()) };
}
const click = (element: Element) => act(async () => { (element as HTMLElement).click(); });

test("a result with structured content shows the server and tool, the text, the arguments and a collapsed tree", async () => {
  const view = await mountCard({
    input: { query: "release", limit: 3, filters: { tag: "ops" } },
    output: 'Found 2 notes.\nStructured content:\n{"notes":[{"id":1},{"id":2}],"total":2}',
  });
  try {
    const text = document.body.textContent ?? "";
    assert.match(text, /Notes server/);
    assert.match(text, /Search notes/);
    assert.match(text, /Found 2 notes\./);
    assert.doesNotMatch(text, /Structured content:\n/, "the marker is not shown as text");
    assert.equal(document.querySelector("[data-testid='mcp-json-tree']"), null, "the tree is collapsed");
    await click(document.querySelector("[data-testid='mcp-structured-content'] > button")!);
    assert.ok(document.querySelector("[data-json-node='/notes/1/id']"), "a small tree opens fully");
    // The arguments are a key/value list inside the call details.
    const detailsToggle = [...document.querySelectorAll("button")].find((button) => /call details/i.test(button.textContent ?? ""));
    assert.ok(detailsToggle);
    await click(detailsToggle!);
    const keys = [...document.querySelectorAll("[data-testid='mcp-argument-list'] dt")].map((node) => node.textContent);
    assert.deepEqual(keys, ["query", "limit", "filters"]);
  } finally {
    await view.unmount();
  }
});

test("a failed call that needs a sign-in shows one button to MCP settings", async () => {
  const view = await mountCard({
    status: "failed",
    error: "MCP server notes-server requires sign-in. Run /mcp to sign in.",
    output: undefined,
  });
  try {
    const buttons = document.querySelectorAll("[data-testid='mcp-sign-in-action']");
    assert.equal(buttons.length, 1);
    await click(buttons[0]!);
    assert.equal(consumeInitialSettingsSection("general"), "mcp");
  } finally {
    await view.unmount();
  }
});

test("a failure that is not about signing in has no sign-in button", async () => {
  const view = await mountCard({ status: "failed", error: "File not found: /tmp/x", output: undefined });
  try {
    assert.equal(document.querySelector("[data-testid='mcp-sign-in-action']"), null);
    assert.match(document.body.textContent ?? "", /File not found/);
  } finally {
    await view.unmount();
  }
});
