// Settings → MCP: Fix with agent on a failed server (specs/mcp-fix-with-agent.md; ledger row 1677).
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpFixWithAgent.row1677.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletMcpServer } from "@orvlet/shared";
import { McpServerList } from "../src/settings/McpServerList.js";
import { buildMcpFixWithAgentPrompt, mcpServerConfigPath } from "../src/settings/mcpFixWithAgent.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";

function server(extra: Partial<OrvletMcpServer> = {}): OrvletMcpServer {
  return {
    id: "orvletagentmcp:user:notes",
    name: "notes",
    enabled: true,
    source: "orvletagentmcp",
    scope: "user",
    status: "error",
    failureKind: "connection_failed",
    error: "spawn /Users/someone/bin/notes-mcp ENOENT",
    stderrTail: "fatal: token=ghp_abcdefghijklmnopqrstuvwxyz0123 rejected",
    config: {
      type: "stdio",
      command: "/Users/someone/bin/notes-mcp",
      args: ["--api-key", "sk-ant-abcdefghijklmnopqrstuvwx", "--verbose"],
      env: { NOTES_TOKEN: "super-secret-value", HOME_DIR: "/x" },
    },
    ...extra,
  } as OrvletMcpServer;
}

test("the prompt names the server, command and config path without secrets", () => {
  const prompt = buildMcpFixWithAgentPrompt(server());
  assert.match(prompt, /The MCP server "notes" failed to start/u);
  assert.match(prompt, /Command: ~\/bin\/notes-mcp --api-key \[REDACTED\] --verbose/u);
  assert.match(prompt, /Environment variables \(names only\): HOME_DIR, NOTES_TOKEN/u);
  assert.match(prompt, /Configuration file: ~\/\.orvlet\/cli\/config\.json/u);
  assert.match(prompt, /spawn ~\/bin\/notes-mcp ENOENT/u);
  assert.match(prompt, /Server error output/u);
  assert.match(prompt, /Ask me before installing anything or changing the configuration/u);
  for (const secret of ["sk-ant-abcdefghijklmnopqrstuvwx", "super-secret-value", "ghp_abcdefghijklmnopqrstuvwxyz0123", "someone"]) {
    assert.ok(!prompt.includes(secret), secret);
  }
});

test("a URL server is listed without query, user info or header values", () => {
  const prompt = buildMcpFixWithAgentPrompt(
    server({
      config: {
        type: "http",
        url: "https://user:pw@mcp.example.com/v1/mcp?key=abc123#frag",
        headers: { Authorization: "Bearer xyz-secret", "X-Team": "red" },
      } as never,
      stderrTail: undefined,
    }),
  );
  assert.match(prompt, /URL: https:\/\/mcp\.example\.com\/v1\/mcp\n/u);
  assert.match(prompt, /Headers \(names only\): Authorization, X-Team/u);
  for (const secret of ["pw@", "abc123", "xyz-secret", "red", "frag"]) assert.ok(!prompt.includes(secret), secret);
  assert.equal(
    mcpServerConfigPath(server({ scope: "workspace", projectPath: "/Users/someone/project" })),
    "~/project/.orvlet/config.json",
  );
  assert.equal(
    mcpServerConfigPath(server({ file: { format: "json", filePath: "/work/.agents/mcp.json" } })),
    "/work/.agents/mcp.json",
  );
});

test("only a failed row offers Fix with agent, and it asks for the prompt without sending", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const asked: OrvletMcpServer[] = [];
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <TooltipProvider>
          <McpServerList
            servers={[server(), server({ id: "ok", name: "healthy", status: "connected", error: undefined, stderrTail: undefined })]}
            onCreate={() => undefined}
            onEdit={() => undefined}
            onToggle={() => undefined}
            onFixWithAgent={(entry) => asked.push(entry)}
            emptyTitle="None"
            emptyDescription="None"
          />
        </TooltipProvider>
      </OrvletIntlProvider>,
    ),
  );
  try {
    assert.equal(container.querySelector("[data-testid=mcp-fix-with-agent-healthy]"), null);
    const button = container.querySelector("[data-testid=mcp-fix-with-agent-notes]") as HTMLButtonElement;
    assert.ok(button);
    await act(async () => button.click());
    assert.deepEqual(asked.map((entry) => entry.name), ["notes"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 2504: Restart is offered only for a failed, enabled server and calls back once", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const restarted: string[] = [];
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <TooltipProvider>
          <McpServerList
            servers={[
              server(),
              server({ id: "off", name: "disabled", enabled: false }),
              server({ id: "ok", name: "healthy", status: "connected", error: undefined, stderrTail: undefined }),
            ]}
            onCreate={() => undefined}
            onEdit={() => undefined}
            onToggle={() => undefined}
            onRestart={(entry) => restarted.push(entry.name)}
            emptyTitle="None"
            emptyDescription="None"
          />
        </TooltipProvider>
      </OrvletIntlProvider>,
    ),
  );
  try {
    assert.equal(container.querySelector("[data-testid=mcp-restart-healthy]"), null);
    assert.equal(container.querySelector("[data-testid=mcp-restart-disabled]"), null);
    const button = container.querySelector("[data-testid=mcp-restart-notes]") as HTMLButtonElement;
    assert.ok(button);
    await act(async () => button.click());
    assert.deepEqual(restarted, ["notes"]);
  } finally {
    await act(async () => root.unmount());
  }
});
