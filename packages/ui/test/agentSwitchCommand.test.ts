// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentSwitchCommand.test.ts
// `/agent <id>` (specs/external-agents.md, "Switching agents in a task"): parsing and the agents offered.
import assert from "node:assert/strict";
import test from "node:test";
import { agentSwitchChoices, parseAgentSwitchCommand } from "../src/external-agents/useAgentSwitchCommands.js";

test("/agent parsing", () => {
  assert.deepEqual(parseAgentSwitchCommand("/agent claude-code"), { target: "claude-code" });
  assert.deepEqual(parseAgentSwitchCommand("  /Agent  Orvlet "), { target: "orvlet" });
  assert.deepEqual(parseAgentSwitchCommand("/agent"), { target: null });
  assert.equal(parseAgentSwitchCommand("/agent a b"), null);
  assert.equal(parseAgentSwitchCommand("/agents"), null);
  assert.equal(parseAgentSwitchCommand("please /agent x"), null);
});

test("choices: Orvlet and installed agents, never the current one", () => {
  const agent = (id: string, installed: boolean) =>
    ({ id, title: id.toUpperCase(), source: "builtIn", installed, installHint: "", env: [] }) as const;
  const agents = [agent("codex", true), agent("gemini", false), agent("fake", true)];
  assert.deepEqual(agentSwitchChoices(agents, null).map((choice) => choice.id), ["codex", "fake"]);
  assert.deepEqual(agentSwitchChoices(agents, "codex").map((choice) => choice.id), ["orvlet", "fake"]);
});

test("choices: a task offers only instances with the same thread home (rows 3066, 3067)", () => {
  const item = (id: string, integration: string | undefined, accountHome: string) =>
    ({ id, title: id, source: "custom", installed: true, installHint: "", env: [], ...(integration ? { integration } : {}), accountHome }) as const;
  const agents = [
    item("codex", undefined, "/h/.codex"),
    item("codex-personal", "codex", "/h/.codex"),
    item("codex-iso", "codex", "/h/.codex-iso"),
    item("claude-code", undefined, "/h/.claude"),
    item("claude-work", "claude-code", "/h/.cw"),
  ];
  assert.deepEqual(agentSwitchChoices(agents, "codex").map((choice) => choice.id), ["orvlet", "codex-personal", "claude-code", "claude-work"]);
  assert.deepEqual(agentSwitchChoices(agents, "claude-work").map((choice) => choice.id), ["orvlet", "codex", "codex-personal", "codex-iso"]);
});
