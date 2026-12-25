import test from "node:test";
import assert from "node:assert/strict";
import {
  parseAndInspectShellCommand,
  getShellCompletions,
} from "../packages/shared/src/shellCommandEditor.js";

test("parseAndInspectShellCommand: handles empty input gracefully", () => {
  const result = parseAndInspectShellCommand("   ");
  assert.equal(result.executable, "");
  assert.equal(result.tokens.length, 0);
  assert.equal(result.subcommands.length, 0);
  assert.equal(result.flags.length, 0);
  assert.equal(result.overallRisk, "low");
});

test("parseAndInspectShellCommand: parses programs, subcommands, and flags correctly", () => {
  const result = parseAndInspectShellCommand('git commit -m "feat: new feature" -a');
  assert.equal(result.executable, "git");
  assert.deepEqual(result.subcommands, ["commit"]);
  assert.ok(result.flags.includes("-m"));
  assert.ok(result.flags.includes("-a"));
  assert.equal(result.hasPipes, false);
  assert.equal(result.hasSudo, false);
  assert.equal(result.overallRisk, "low");
});

test("parseAndInspectShellCommand: detects high risk commands like sudo and rm -rf", () => {
  const sudoResult = parseAndInspectShellCommand("sudo rm -rf /tmp/cache");
  assert.equal(sudoResult.hasSudo, true);
  assert.equal(sudoResult.overallRisk, "high");

  const hardResetResult = parseAndInspectShellCommand("git reset --hard HEAD~1");
  assert.equal(hardResetResult.overallRisk, "medium");
});

test("parseAndInspectShellCommand: detects pipelines and operators", () => {
  const result = parseAndInspectShellCommand("cat app.log | grep ERROR");
  assert.equal(result.hasPipes, true);
  assert.ok(result.explanation.includes("with piped output"));
});

test("getShellCompletions: offers completions for flags and history", () => {
  const flagCompletions = getShellCompletions("git -m", 6);
  assert.ok(flagCompletions.some((c) => c.label === "-m" || c.label === "--message"));

  const history = ["pnpm install", "pnpm test"];
  const histCompletions = getShellCompletions("pnpm in", 7, history);
  assert.ok(histCompletions.some((c) => c.label === "pnpm install"));
});
