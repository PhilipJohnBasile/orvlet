// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/cursorLocalSettingsAndRestart.row3109.test.tsx
// Row 3109 (specs/cursor-local-agent-row3109.md): Cursor Settings panel (API key save/sign-out +
// read-only MCP/plugin config inspection without secret leaks) and Restart agent session UI controls.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { CursorDiskConfigSummary } from "@orvlet/shared/cursor-local";
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";
import {
  addExternalAgentRestartListener,
  requestRestartExternalAgent,
} from "../src/v4/externalAgentCompactRequests.js";

void testDom;

const { CursorLocalPanel } = await import("../src/settings/CursorLocalPanel.js");
const { ExternalAgentOptionsBar } = await import("../src/v4/ExternalAgentOptionsBar.js");

function makeCursorAgent(hasStoredApiKey: boolean): ExternalAgentListItem {
  return {
    id: "cursor",
    title: "Cursor",
    source: "builtIn",
    installed: true,
    protocol: "cursor-local",
    commandLine: "/usr/local/bin/cursor-agent acp",
    installHint: "Install Cursor CLI.",
    env: ["CURSOR_API_KEY"],
    cursorAuth: {
      hasStoredApiKey,
      authMode: hasStoredApiKey ? "stored-api-key" : "cursor-cli",
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
}

test("CursorLocalPanel saves and forgets API key and inspects on-disk MCP/plugins read-only", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  const savedKeys: string[] = [];
  let clearedCount = 0;
  let inspectedWorkspace: string | undefined;
  const mockSummary: CursorDiskConfigSummary = {
    mcpServers: [
      {
        name: "docs-server",
        scope: "project",
        sourcePath: ".cursor/mcp.json",
        transport: "stdio",
        command: "docs-mcp",
        envKeys: ["DOCS_TOKEN"],
        headerKeys: [],
        hasRedactedSecrets: true,
        status: "configured",
      },
    ],
    plugins: [
      {
        id: "kit",
        name: "Workspace Kit",
        version: "2.0.0",
        scope: "user",
        sourcePath: "~/.cursor/plugins/kit/plugin.json",
        status: "configured",
        mcpServerNames: ["docs-server"],
      },
    ],
    diagnostics: [],
    inspectedAt: "2026-11-20T00:00:00.000Z",
  };

  const renderPanel = (hasStoredApiKey: boolean) =>
    act(() => {
      root.render(
        createElement(CursorLocalPanel, {
          agent: makeCursorAgent(hasStoredApiKey),
          workspacePath: "/tmp/demo-project",
          busy: false,
          onSaveApiKey: async (key: string) => {
            savedKeys.push(key);
          },
          onClearApiKey: async () => {
            clearedCount += 1;
          },
          onInspectConfig: async (ws?: string) => {
            inspectedWorkspace = ws;
            return mockSummary;
          },
        }),
      );
    });

  try {
    renderPanel(false);
    assert.equal(host.querySelector('[data-testid="settings-cursor-auth-badge"]')?.textContent, "Using Cursor sign-in");
    assert.equal(host.querySelector('[data-testid="settings-cursor-api-key-clear"]'), null);

    const input = host.querySelector('[data-testid="settings-cursor-api-key-input"]') as HTMLInputElement;
    assert.equal(input.type, "password");
    await act(async () => {
      setInputValue(input, "cur_ui_test_key");
    });

    const saveBtn = host.querySelector('[data-testid="settings-cursor-api-key-save"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    assert.deepEqual(savedKeys, ["cur_ui_test_key"]);
    assert.equal(input.value, "", "write-only API key input clears after saving");

    renderPanel(true);
    assert.equal(host.querySelector('[data-testid="settings-cursor-auth-badge"]')?.textContent, "API key saved");
    const clearBtn = host.querySelector('[data-testid="settings-cursor-api-key-clear"]') as HTMLButtonElement;
    await act(async () => {
      clearBtn.click();
    });
    assert.equal(clearedCount, 1);

    const inspectBtn = host.querySelector('[data-testid="settings-cursor-inspect-config"]') as HTMLButtonElement;
    await act(async () => {
      inspectBtn.click();
    });
    assert.equal(inspectedWorkspace, "/tmp/demo-project");
    assert.match(host.textContent ?? "", /docs-server/u);
    assert.match(host.textContent ?? "", /Workspace Kit/u);
    assert.match(host.textContent ?? "", /Secrets withheld/u);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("ExternalAgentOptionsBar exposes Restart session button and respects disabled state", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let restarted = 0;

  try {
    act(() => {
      root.render(
        createElement(ExternalAgentOptionsBar, {
          title: "Cursor",
          options: [
            {
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "composer-2",
              values: [{ id: "composer-2", name: "Composer 2" }],
            },
          ],
          disabled: false,
          onSelect: () => undefined,
          onRestart: () => {
            restarted += 1;
          },
        }),
      );
    });
    const btn = host.querySelector('[data-testid="external-agent-restart-session"]') as HTMLButtonElement;
    assert.ok(btn);
    assert.equal(btn.disabled, false);
    act(() => btn.click());
    assert.equal(restarted, 1);

    act(() => {
      root.render(
        createElement(ExternalAgentOptionsBar, {
          title: "Cursor",
          options: [
            {
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "composer-2",
              values: [{ id: "composer-2", name: "Composer 2" }],
            },
          ],
          disabled: true,
          onSelect: () => undefined,
          onRestart: () => {
            restarted += 1;
          },
        }),
      );
    });
    assert.equal(btn.disabled, true);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("requestRestartExternalAgent routes once to the matching task pane listener", () => {
  const target = { workspacePath: "/repo", workspaceIdentity: "local:/repo", taskId: "task-cursor-1" };
  let calls = 0;
  const disposeA = addExternalAgentRestartListener(target, () => {
    calls += 1;
  });
  const disposeB = addExternalAgentRestartListener(target, () => {
    calls += 1;
  });
  try {
    assert.equal(requestRestartExternalAgent(target), true);
    assert.equal(calls, 1, "split panes showing the same task must not dispatch restart twice");
    assert.equal(requestRestartExternalAgent({ workspacePath: "/repo", taskId: "other-task" }), false);
  } finally {
    disposeA();
    disposeB();
  }
});
