import assert from "node:assert/strict";
import test from "node:test";
import { pluginLoadFailures, sanitizePluginFailureMessage } from "../src/v4/pluginLoadFailures.js";

test("row 2557: only error diagnostics become lines, named by id then folder name", () => {
  const lines = pluginLoadFailures([
    { code: "a", message: "Invalid plugin name: ", severity: "error", pluginName: "broken-plugin" },
    { code: "b", message: "bad hook", severity: "error", pluginId: "demo@local" },
    { code: "c", message: "just a warning", severity: "warning", pluginId: "w@local" },
    { code: "d", message: "no name", severity: "error" },
    { code: "a", message: "Invalid plugin name: ", severity: "error", pluginName: "broken-plugin" },
  ]);
  assert.deepEqual(lines.map((l) => l.plugin), ["broken-plugin", "demo@local", "unknown"]);
});

test("row 2557: absolute paths are removed and long messages are capped", () => {
  assert.equal(sanitizePluginFailureMessage("Plugin manifest not found: /Users/me/secret/plugins/x"), "Plugin manifest not found: <path>");
  assert.ok(sanitizePluginFailureMessage("x".repeat(500)).length <= 240);
});
