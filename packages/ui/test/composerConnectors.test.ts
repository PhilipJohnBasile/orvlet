// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/composerConnectors.test.ts
// Connectors for this task (specs/composer-controls.md): the popover lists the project's MCP servers
// with their switch state, and keeps a turned-off server visible when it is no longer listed.
import assert from "node:assert/strict";
import test from "node:test";
import { buildTaskConnectorRows } from "../src/v4/composer/V4ComposerConnectorsMenu.js";

test("listed servers are sorted and show whether this task turned them off", () => {
  const rows = buildTaskConnectorRows(
    { notes: { status: "connected" }, github: { status: "failed" } },
    ["github"],
  );
  assert.deepEqual(rows, [
    { name: "github", enabled: false, status: "failed" },
    { name: "notes", enabled: true, status: "connected" },
  ]);
});

test("a server turned off here but removed from the project stays listed so it can be turned back on", () => {
  assert.deepEqual(buildTaskConnectorRows({}, ["old-server"]), [{ name: "old-server", enabled: false }]);
  assert.deepEqual(buildTaskConnectorRows({}, []), []);
});
