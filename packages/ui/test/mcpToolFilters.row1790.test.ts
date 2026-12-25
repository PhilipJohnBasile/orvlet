// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpToolFilters.row1790.test.ts
// Settings > MCP tool allow and deny lists and startup and tool-call timeouts
// (specs/mcp-tool-filters-and-timeouts.md, rows 1790 and 1795): the form round-trips them into the
// stored server config and the shared schema bounds them.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { z } from "zod";
import { mcpStartupAndOutputFieldsShape, readMcpStartupAndOutputFields } from "@orvlet/shared/mcp-server-limits";
import { McpServerLimitsFields } from "../src/settings/McpServerLimitsFields.js";
import { EMPTY_FORM, formToConfig, serverToForm } from "../src/settings/mcpSettingsShared.js";

test("tool lists and timeouts round-trip through the form", () => {
  const config = formToConfig({
    ...EMPTY_FORM,
    name: "docs",
    type: "stdio",
    command: "docs",
    enabledTools: "search\nfetch",
    disabledTools: "delete, purge",
    startupTimeoutMs: "20000",
    toolTimeoutMs: "90000",
  });
  assert.deepEqual(config.enabledTools, ["search", "fetch"]);
  assert.deepEqual(config.disabledTools, ["delete", "purge"]);
  assert.equal(config.startupTimeoutMs, 20000);
  assert.equal(config.toolTimeoutMs, 90000);
  const again = formToConfig(serverToForm({ name: "docs", config, scope: "user" } as never));
  assert.deepEqual(again, config);
});

test("empty fields store nothing and invalid timeouts are refused", () => {
  const config = formToConfig({ ...EMPTY_FORM, name: "docs", type: "stdio", command: "docs" });
  for (const key of ["enabledTools", "disabledTools", "startupTimeoutMs", "toolTimeoutMs"]) {
    assert.equal((config as Record<string, unknown>)[key], undefined, key);
  }
  assert.throws(() => formToConfig({ ...EMPTY_FORM, name: "d", type: "stdio", command: "d", toolTimeoutMs: "5" }), /timeouts/u);
});

test("the shared schema bounds the lists and the reader drops invalid fields", () => {
  const schema = z.object(mcpStartupAndOutputFieldsShape);
  assert.ok(schema.safeParse({ enabledTools: ["a"], disabledTools: ["b"], startupTimeoutMs: 100, toolTimeoutMs: 3_600_000 }).success);
  assert.equal(schema.safeParse({ startupTimeoutMs: 99 }).success, false);
  assert.equal(schema.safeParse({ enabledTools: [""] }).success, false);
  assert.deepEqual(
    readMcpStartupAndOutputFields({ enabledTools: ["ok", 3, " "], toolTimeoutMs: 1.5, startupTimeoutMs: 500 }),
    { enabledTools: ["ok"], startupTimeoutMs: 500 },
  );
});

test("the settings form shows the controls", () => {
  const html = renderToStaticMarkup(createElement(McpServerLimitsFields, { form: {} as never, update: () => undefined }));
  for (const id of ["mcp-server-enabled-tools", "mcp-server-disabled-tools", "mcp-server-startup-timeout", "mcp-server-tool-timeout"]) {
    assert.ok(html.includes(id), id);
  }
});
