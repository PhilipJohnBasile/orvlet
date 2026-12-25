// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/plugin-manager-proposal.test.ts
// Row 2513 (specs/plugin-manager-tool.md "Proposing a plugin in chat"): the model is told to propose
// an uninstalled plugin and install only through the approval prompt.
import assert from "node:assert/strict";
import test from "node:test";
import type { PluginManagerPort } from "@orvlet/contracts";
import { createPluginManagerToolEntry } from "../src/tool/handlers/plugin-manager.ts";

test("PluginManager tells the model to propose uninstalled plugins via the approval prompt", () => {
  const entry = createPluginManagerToolEntry({} as unknown as PluginManagerPort);
  const text = [entry.metadata.description, ...(entry.metadata.modelInstructions ?? [])].join("\n");
  assert.match(text, /benefit from an uninstalled plugin|clearly benefit from a plugin that is not installed/);
  assert.match(text, /approval prompt/);
  assert.match(text, /Never install without that prompt/);
  assert.match(text, /do not ask again after a decline/);
});
