// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/dynamic-workflow/test/persona-tools.test.ts
// specs/dynamic-workflows.md, "Per-actor tool lists": `agent(name, { tools })` compiles against the
// facade, and the engine refuses a tools value that is not a bounded list of tool names.
import assert from "node:assert/strict";
import test from "node:test";
import { analyzeWorkflowScript } from "../src/analysis/analyze.ts";
import { personaToolsProblem } from "../src/engine/persona.ts";

test("a persona with a tool list compiles", () => {
  const result = analyzeWorkflowScript(
    `phase("Read");\nconst answer = await agent("reader", { system: "You read.", tools: ["Read", "Grep"] }).ask("Read the README.");\nreturn answer;`,
  );
  assert.deepEqual(result.diagnostics.map((diagnostic) => diagnostic.message), []);
  const wrongType = analyzeWorkflowScript(
    `phase("Read");\nconst answer = await agent("reader", { tools: "Bash" }).ask("x");\nreturn answer;`,
  );
  assert.equal(wrongType.ok, false, "tools must be a list of names");
});

test("the engine accepts only a bounded list of tool names", () => {
  assert.equal(personaToolsProblem(undefined), undefined);
  assert.equal(personaToolsProblem([]), undefined);
  assert.equal(personaToolsProblem(["WebSearch", "WebFetch"]), undefined);
  assert.match(String(personaToolsProblem("Bash")), /array/u);
  assert.match(String(personaToolsProblem([""])), /tool name/u);
  assert.match(String(personaToolsProblem([42])), /tool name/u);
  assert.match(String(personaToolsProblem(["x".repeat(129)])), /tool name/u);
  assert.match(String(personaToolsProblem(Array.from({ length: 65 }, (_, i) => `T${i}`))), /at most 64/u);
});
