import assert from "node:assert/strict";
import test from "node:test";
import { buildManageSlashCommands } from "../src/v4/manageSlashCommands.js";

test("offers /plugin, /mcp and /skills and opens the matching Settings section", () => {
  const opened: string[] = [];
  const commands = buildManageSlashCommands({ cliSlashCommandNames: new Set(), openSection: (section) => opened.push(section) });
  assert.deepEqual(commands.map((command) => command.value), ["plugin", "mcp", "skills"]);
  commands.forEach((command) => command.run());
  assert.deepEqual(opened, ["plugin", "mcp", "skill"]);
});

test("skips names the agent provides itself and offers nothing without a Settings tab", () => {
  assert.deepEqual(buildManageSlashCommands({ cliSlashCommandNames: new Set(["mcp"]), openSection: () => undefined }).map((c) => c.value), ["plugin", "skills"]);
  assert.deepEqual(buildManageSlashCommands({ cliSlashCommandNames: new Set(), openSection: undefined }), []);
});
