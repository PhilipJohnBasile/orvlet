// Run with: pnpm exec tsx --test packages/shared/test/turn-tool-withholding.row2519.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { describeWithheld, withholdToolsForTurn } from "../src/turn-tool-withholding.js";

const tools = [{ name: "Read" }, { name: "Bash" }, { name: "mcp__db__query" }, { name: "mcp__db__drop" }];

test("exact and prefix rules withhold tools for the turn and say why", () => {
  const { offered, withheld } = withholdToolsForTurn(tools, [
    { pattern: "Bash", reason: "user disabled the shell for this turn" },
    { pattern: "mcp__db__*", reason: "policy: database tools off" },
  ]);
  assert.deepEqual(offered.map((tool) => tool.name), ["Read"]);
  assert.deepEqual(withheld.map((entry) => entry.name), ["Bash", "mcp__db__query", "mcp__db__drop"]);
  assert.match(describeWithheld(withheld), /Bash \(user disabled the shell for this turn\)/u);
});

test("no rules withholds nothing", () => {
  const { offered, withheld } = withholdToolsForTurn(tools, []);
  assert.equal(offered.length, 4);
  assert.equal(describeWithheld(withheld), "No tools were withheld this turn.");
});
