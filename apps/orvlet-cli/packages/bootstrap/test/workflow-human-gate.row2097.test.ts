// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workflow-human-gate.row2097.test.ts
// `world.gate(step, summary)` (specs/workflow-approval-gates.md): a registered, journaled world op. Only a human
// release (the gate port resolves true) lets the script go on; the agent has no way to approve or bypass it.
import assert from "node:assert/strict";
import test from "node:test";
import { FACADE_DTS } from "@orvlet/dynamic-workflow";
import { WORLD_READ_REGISTRY } from "../../dynamic-workflow/src/facade/registry.ts";
import { executeWorldRead } from "../src/app/workflow-world-read.js";

const baseDeps = { cwd: "/work", executionPort: {} as never, fileSystemPort: {} as never };

test("world.gate is registered and declared", () => {
  assert.ok(WORLD_READ_REGISTRY.some((row) => row.container === "world" && row.member === "gate" && row.op === "gate"));
  assert.match(FACADE_DTS, /gate\(step: string, summary: string\): Promise<\{ released: true \}>;/u);
});

test("a human release resolves; a denial or a missing port rejects (fail closed)", async () => {
  const asked: unknown[] = [];
  const allow = async (request: { step: string; summary: string }) => { asked.push(request); return true; };
  assert.deepEqual(await executeWorldRead({ ...baseDeps, gate: allow }, "gate", [" draft ", "Release the draft?"]), { released: true });
  assert.deepEqual(asked, [{ step: "draft", summary: "Release the draft?" }]);
  await assert.rejects(executeWorldRead({ ...baseDeps, gate: async () => false }, "gate", ["draft", "s"]), /was not released; the steps that use it did not run/u);
  await assert.rejects(executeWorldRead(baseDeps, "gate", ["draft", "s"]), /world\.gate is not available here/u);
  await assert.rejects(executeWorldRead({ ...baseDeps, gate: allow }, "gate", ["draft"]), /takes a step name and a summary/u);
  await assert.rejects(executeWorldRead({ ...baseDeps, gate: allow }, "gate", ["", "s"]), /takes a step name and a summary/u);
});

test("a script using world.gate compiles and lowers to a journaled read", async () => {
  const { compileWorkflowScript } = await import("../../dynamic-workflow/src/compiler/compile.ts");
  const { lowerWorkflowScript } = await import("../../dynamic-workflow/src/lowering/lower.ts");
  const script = [
    'phase("Draft");',
    'const draft = await agent("writer", { tools: [] }).ask("Write the notice.");',
    'await world.gate("draft", "Release the draft notice to the publisher?");',
    'const published = await agent("publisher", { tools: [] }).ask("Publish: " + draft);',
    "return { published };",
  ].join("\n");
  const compiled = compileWorkflowScript(script);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  const lowered = lowerWorkflowScript(script) as unknown as { ok: boolean; lowered: { code: string } };
  assert.equal(lowered.ok, true);
  assert.match(lowered.lowered.code, /__host\.worldRead\("world-read#\d+", "gate", \["draft", "Release the draft notice to the publisher\?"\]\)/u);
});

test("a gate's journal hash follows its summary, so an upstream edit that changes it asks the person again", async () => {
  const { inputHash } = await import("../../dynamic-workflow/src/engine/hash.ts");
  const before = inputHash({ op: "gate", args: ["draft", "Release? first draft"] });
  assert.equal(inputHash({ op: "gate", args: ["draft", "Release? first draft"] }), before);
  assert.notEqual(inputHash({ op: "gate", args: ["draft", "Release? edited draft"] }), before);
});
