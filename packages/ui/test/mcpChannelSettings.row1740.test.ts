// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpChannelSettings.row1740.test.ts
// Settings > MCP channel fields (specs/mcp-channels.md): the per-server enable, sender allowlist and
// approval relay round-trip through the form and the shared schema/reader.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formToLimits, limitsToForm } from "../src/settings/mcpServerLimitsForm.js";
import { McpServerLimitsFields } from "../src/settings/McpServerLimitsFields.js";
import { mcpStartupAndOutputFieldsShape, readMcpStartupAndOutputFields } from "@orvlet/shared/mcp-server-limits";
import { z } from "zod";
import { EMPTY_FORM, formToConfig, serverToForm } from "../src/settings/mcpSettingsShared.js";

test("channel fields round-trip through the form", () => {
  const form = limitsToForm({ channelEnabled: true, channelAllowedSenders: ["alice@example.com", "*"], channelRelayApprovals: true });
  assert.equal(form.channelAllowedSenders, "alice@example.com\n*");
  assert.deepEqual(JSON.parse(JSON.stringify(formToLimits({ ...form, channelAllowedSenders: "alice@example.com, bob\n\n" }))), {
    channelEnabled: true,
    channelAllowedSenders: ["alice@example.com", "bob"],
    channelRelayApprovals: true,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(formToLimits(limitsToForm({})))), {});
  // Through the settings file path as well: form -> config -> form -> config.
  const config = formToConfig({ ...EMPTY_FORM, name: "ci", type: "stdio", command: "ci", channelEnabled: true, channelAllowedSenders: "alice\nbob", channelRelayApprovals: true });
  assert.equal(config.channelEnabled, true);
  assert.deepEqual(config.channelAllowedSenders, ["alice", "bob"]);
  assert.equal(config.channelRelayApprovals, true);
  const again = formToConfig(serverToForm({ name: "ci", config, scope: "user" } as never));
  assert.deepEqual(again, config);
});

test("the shared schema bounds the allowlist and the reader drops invalid fields", () => {
  const schema = z.object(mcpStartupAndOutputFieldsShape);
  assert.ok(schema.safeParse({ channelEnabled: true, channelAllowedSenders: ["a"] }).success);
  assert.equal(schema.safeParse({ channelAllowedSenders: Array.from({ length: 51 }, (_, i) => `s${i}`) }).success, false);
  assert.equal(schema.safeParse({ channelAllowedSenders: [""] }).success, false);
  assert.deepEqual(
    readMcpStartupAndOutputFields({ channelEnabled: true, channelRelayApprovals: "yes", channelAllowedSenders: ["ok", 3, " "] }),
    { channelEnabled: true, channelAllowedSenders: ["ok"] },
  );
});

test("the settings form shows the channel controls", () => {
  const html = renderToStaticMarkup(
    createElement(McpServerLimitsFields, { form: { channelEnabled: true } as never, update: () => undefined }),
  );
  for (const id of ["mcp-server-channel-enabled", "mcp-server-channel-senders", "mcp-server-channel-relay"]) {
    assert.ok(html.includes(id), id);
  }
});
