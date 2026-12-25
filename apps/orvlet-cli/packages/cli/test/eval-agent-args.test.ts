// The headless agent run of an evaluation case receives its prompt safely (specs/evaluations.md).
import assert from "node:assert/strict";
import test from "node:test";
import { parseGlobalArgs } from "../src/arguments.ts";
import { evaluationAgentArgs } from "../src/eval-command.ts";

test("a prompt that starts with a dash reaches the agent as the prompt", () => {
  for (const prompt of ["- remove the unused import", "--help me fix the build", "-p", "plain"]) {
    const args = evaluationAgentArgs({
      evaluationCase: { prompt, agentProfile: "reviewer" },
      model: { id: "fixture/model" },
      cwd: "/tmp/worktree",
    });
    const parsed = parseGlobalArgs(args);
    assert.equal(parsed.values.prompt, prompt);
    assert.equal(parsed.values.help, undefined);
    assert.equal(parsed.values.cwd, "/tmp/worktree");
    assert.equal(parsed.values["agent-profile"], "reviewer");
    assert.deepEqual(parsed.positionals, []);
  }
});
